import React from 'react';
import { createRoot } from 'react-dom/client';
import { QRCodeCanvas } from 'qrcode.react';

/**
 * Renders a QR code offscreen using QRCodeCanvas and returns a PNG data URL.
 */
export async function renderQrCodePngDataUrl(value: string, size = 320): Promise<string> {
  const container = document.createElement('div');
  container.style.position = 'fixed';
  container.style.left = '-9999px';
  container.style.top = '-9999px';
  container.style.width = `${size}px`;
  container.style.height = `${size}px`;
  container.style.pointerEvents = 'none';
  document.body.appendChild(container);

  const root = createRoot(container);
  try {
    root.render(
      React.createElement(QRCodeCanvas, {
        value,
        size,
        level: 'M',
        includeMargin: true,
        bgColor: '#ffffff',
        fgColor: '#000000',
      })
    );

    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    );

    const canvas = container.querySelector('canvas');
    if (!canvas) {
      throw new Error('Falha ao renderizar imagem PNG do QR Code Pix.');
    }
    return canvas.toDataURL('image/png');
  } finally {
    root.unmount();
    container.remove();
  }
}
