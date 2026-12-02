import React from 'react';
import {createRoot} from 'react-dom/client';
import {MemoryRouter} from 'react-router-dom';
import {Toaster} from 'sonner';
import {Matrizes} from '../../src/pages/Matrizes';
import {SmartCalculatorWorkflow} from '../../src/components/orders/SmartCalculatorWorkflow';
import {CreateInstallmentAgreementModal} from '../../src/components/billing/CreateInstallmentAgreementModal';

const params = new URLSearchParams(location.search);
const agreementClient = {
  id: 'test-client', name: 'Cliente de teste', orders: [
    { id: 'order-1', order_number: 1, created_at: '2026-11-01', total_amount: 300, payment_status: 'pending' as const },
  ],
};
createRoot(document.getElementById('root')!).render(
  <React.StrictMode><MemoryRouter><Toaster />
    {params.has('agreement')
      ? <CreateInstallmentAgreementModal isOpen onClose={() => {}} clientData={agreementClient} />
      : params.has('order') ? <SmartCalculatorWorkflow mode="standalone" /> : <Matrizes />}
  </MemoryRouter></React.StrictMode>,
);
