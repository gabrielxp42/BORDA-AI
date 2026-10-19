import React, { createContext, useContext, useState, useEffect } from 'react';
import { supabase } from '../integrations/supabase/client';
import { useAuth } from './AuthContext';
import { PricingRule } from '../types/borda';

const DEFAULT_PRICING_RULES = [
  { name: 'Base Milheiro de Pontos', rule_type: 'thousand_stitches', value: 0.65, display_order: 1, is_active: true },
  { name: 'Margem Operacional Padrao', rule_type: 'percent_addon', value: 20, display_order: 2, is_active: true },
  { name: 'Adicional 1 a 6 Cores', rule_type: 'color_percent', min_value: 1, max_value: 6, value: 20, display_order: 3, is_active: true },
  { name: 'Adicional 7 a 12 Cores', rule_type: 'color_percent', min_value: 7, max_value: 12, value: 30, display_order: 4, is_active: true },
  { name: 'Adicional Acima de 12 Cores', rule_type: 'color_percent', min_value: 13, max_value: 999, value: 40, display_order: 5, is_active: true },
  { name: 'Adicional Bastidor Grande', rule_type: 'percent_addon', value: 30, display_order: 6, is_active: true },
  { name: 'Adicional Laser', rule_type: 'fixed_addon', value: 0.5, display_order: 7, is_active: true },
  { name: 'Adicional Prensa', rule_type: 'fixed_addon', value: 0.5, display_order: 8, is_active: true },
  { name: 'Adicional Peca Pronta', rule_type: 'percent_addon', value: 50, display_order: 9, is_active: true },
  { name: 'Adicional Fringe', rule_type: 'percent_addon', value: 30, display_order: 10, is_active: true },
];

interface PricingContextType {
  rules: PricingRule[];
  loading: boolean;
  updateRule: (id: string, updates: Partial<PricingRule>) => Promise<boolean>;
  saveAllRules: (updatedRules: PricingRule[]) => Promise<boolean>;
  refreshRules: () => Promise<void>;
  isModalOpen: boolean;
  openPricingModal: () => void;
  closePricingModal: () => void;
}

const PricingContext = createContext<PricingContextType | undefined>(undefined);

const LOCAL_STORAGE_RULES_KEY = 'borda_pricing_rules';

export const PricingProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user } = useAuth();
  const [rules, setRules] = useState<PricingRule[]>(() => {
    try {
      const stored = localStorage.getItem(LOCAL_STORAGE_RULES_KEY);
      if (stored) {
        return JSON.parse(stored);
      }
    } catch { /* fallback */ }
    return DEFAULT_PRICING_RULES.map((r, i) => ({ ...r, id: String(i + 1), created_at: '' }));
  });
  const [loading, setLoading] = useState<boolean>(true);
  const [isModalOpen, setIsModalOpen] = useState<boolean>(false);

  const fetchRules = async () => {
    setLoading(true);
    try {
      if (!user?.id) {
        setLoading(false);
        return;
      }

      const { data, error } = await supabase
        .from('pricing_rules')
        .select('*')
        .eq('user_id', user.id)
        .order('display_order', { ascending: true });

      // Erro de consulta NAO pode cair no ramo de semeadura: era o que
      // reinseria as 10 regras padrao e trazia de volta os adicionais que o
      // usuario tinha apagado de proposito. Como toda atualizacao recarrega a
      // pagina, qualquer falha de rede nesse instante bagunçava a tabela —
      // foi o "toda vez que voce sobe alguma atualizacao, modifica essa tabela".
      if (error) {
        console.warn('[Pricing] Falha ao ler as regras; mantendo o que ja esta em cache.', error);
        setLoading(false);
        return;
      }

      if (data && data.length > 0) {
        // DEDUPLICAÇÃO CIRÚRGICA: Se houver duplicatas (mesmo name), manter apenas
        // a PRIMEIRA ocorrência (mais antiga / menor display_order) e apagar as extras
        const seen = new Map<string, PricingRule>();
        const duplicateIds: string[] = [];

        for (const rule of data) {
          const key = rule.name;
          if (!seen.has(key)) {
            seen.set(key, rule as PricingRule);
          } else {
            // Este é um duplicado — marcar para exclusão
            duplicateIds.push(rule.id);
          }
        }

        // Apagar duplicatas silenciosamente no banco (sem afetar as regras originais)
        if (duplicateIds.length > 0) {
          console.warn(`[Pricing] Detectadas ${duplicateIds.length} regras duplicadas. Limpando automaticamente...`);
          await supabase
            .from('pricing_rules')
            .delete()
            .in('id', duplicateIds);
        }

        const cleanRules = Array.from(seen.values());
        setRules(cleanRules);
        localStorage.setItem(LOCAL_STORAGE_RULES_KEY, JSON.stringify(cleanRules));
        // Quem ja tem regras nunca mais deve ser semeado, mesmo que um dia
        // apague todas.
        try { localStorage.setItem(`${LOCAL_STORAGE_RULES_KEY}-semeado-${user.id}`, '1'); } catch { /* sem storage */ }
      } else {
        // Tabela realmente vazia. Semeia UMA unica vez por usuario: apagar
        // todas as regras e uma escolha legitima e nao deve ser desfeita.
        const chaveSemeado = `${LOCAL_STORAGE_RULES_KEY}-semeado-${user.id}`;
        let jaSemeou = false;
        try { jaSemeou = localStorage.getItem(chaveSemeado) === '1'; } catch { /* sem storage */ }

        if (jaSemeou) {
          setRules([]);
          try { localStorage.setItem(LOCAL_STORAGE_RULES_KEY, '[]'); } catch { /* sem storage */ }
          setLoading(false);
          return;
        }

        const rulesToInsert = DEFAULT_PRICING_RULES.map(r => ({
          ...r,
          user_id: user.id
        }));

        const { data: inserted, error: insertError } = await supabase
          .from('pricing_rules')
          .insert(rulesToInsert)
          .select();

        if (!insertError && inserted) {
          setRules(inserted as PricingRule[]);
          localStorage.setItem(LOCAL_STORAGE_RULES_KEY, JSON.stringify(inserted));
          try { localStorage.setItem(chaveSemeado, '1'); } catch { /* sem storage */ }
        }
      }
    } catch (err) {
      console.warn("Erro ao carregar regras do Supabase, utilizando localStorage:", err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchRules();
  }, [user]);

  const updateRule = async (id: string, updates: Partial<PricingRule>): Promise<boolean> => {
    const updated = rules.map(r => r.id === id ? { ...r, ...updates } : r);
    setRules(updated);
    try {
      localStorage.setItem(LOCAL_STORAGE_RULES_KEY, JSON.stringify(updated));
      await supabase
        .from('pricing_rules')
        .update(updates)
        .eq('id', id);
      return true;
    } catch (err) {
      console.warn("Erro ao atualizar regra no Supabase (salvo no localStorage):", err);
      return true;
    }
  };

  const saveAllRules = async (updatedRules: PricingRule[]): Promise<boolean> => {
    try {
      setRules(updatedRules);
      localStorage.setItem(LOCAL_STORAGE_RULES_KEY, JSON.stringify(updatedRules));

      for (const rule of updatedRules) {
        await supabase
          .from('pricing_rules')
          .update({
            value: rule.value,
            is_active: rule.is_active,
            min_value: rule.min_value,
            max_value: rule.max_value
          })
          .eq('id', rule.id);
      }
      return true;
    } catch (err) {
      console.warn("Erro ao salvar conjunto de regras no Supabase (salvo no localStorage):", err);
      return true;
    }
  };

  const openPricingModal = () => setIsModalOpen(true);
  const closePricingModal = () => setIsModalOpen(false);

  return (
    <PricingContext.Provider value={{
      rules,
      loading,
      updateRule,
      saveAllRules,
      refreshRules: fetchRules,
      isModalOpen,
      openPricingModal,
      closePricingModal
    }}>
      {children}
    </PricingContext.Provider>
  );
};

export const usePricing = () => {
  const context = useContext(PricingContext);
  if (!context) {
    throw new Error('usePricing deve ser usado dentro de um PricingProvider');
  }
  return context;
};
