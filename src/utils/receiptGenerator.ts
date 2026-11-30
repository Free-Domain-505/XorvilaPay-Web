export interface PaymentReceiptData {
  merchantName: string;
  amountFormatted: string;
  orderId: string;
  transactionRef: string;
  gatewayTxnId?: string | null;
  bankUtr?: string | null;
  paidAtFormatted: string;
  paymentMethod?: string;
  verificationStatus?: string;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function loadImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

/**
 * Generates and downloads a crisp PNG receipt card without exposing any merchant VPA.
 */
export async function downloadPngPaymentReceipt(data: PaymentReceiptData): Promise<boolean> {
  if (typeof document === 'undefined') return false;

  const width = 920;
  const height = 1120;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return false;

  // Outer card background
  ctx.fillStyle = '#ECFDF5';
  ctx.fillRect(0, 0, width, height);

  // Inner white receipt card
  drawRoundedRect(ctx, 44, 44, width - 88, height - 88, 36);
  ctx.fillStyle = '#FFFFFF';
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#A7F3D0';
  ctx.stroke();

  // Emerald header strip
  drawRoundedRect(ctx, 44, 44, width - 88, 250, 36);
  ctx.fillStyle = '#059669';
  ctx.fill();

  const logo = await loadImage('/assets/xorvila-logo.jpg');
  if (logo) {
    ctx.save();
    drawRoundedRect(ctx, 88, 86, 68, 68, 16);
    ctx.clip();
    ctx.drawImage(logo, 88, 86, 68, 68);
    ctx.restore();
  }

  ctx.fillStyle = '#FFFFFF';
  ctx.font = 'bold 34px sans-serif';
  ctx.fillText('Xorvila Pay', 176, 122);
  ctx.font = '500 20px sans-serif';
  ctx.fillStyle = '#D1FAE5';
  ctx.fillText(data.merchantName || 'Verified Merchant Checkout', 176, 152);

  // Verified badge top right
  drawRoundedRect(ctx, width - 290, 96, 200, 44, 22);
  ctx.fillStyle = 'rgba(255,255,255,0.22)';
  ctx.fill();
  ctx.fillStyle = '#FFFFFF';
  ctx.font = 'bold 18px sans-serif';
  ctx.fillText('PAYMENT VERIFIED', width - 270, 125);

  // Success headline
  ctx.fillStyle = '#FFFFFF';
  ctx.font = 'bold 36px sans-serif';
  ctx.fillText('Payment Successful!', 88, 226);
  ctx.fillStyle = '#ECFDF5';
  ctx.font = '500 21px sans-serif';
  ctx.fillText('Your payment has been securely verified.', 88, 260);

  // Amount highlight panel
  drawRoundedRect(ctx, 88, 334, width - 176, 148, 24);
  ctx.fillStyle = '#F0FDF4';
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#BBF7D0';
  ctx.stroke();

  ctx.fillStyle = '#047857';
  ctx.font = 'bold 18px sans-serif';
  ctx.fillText('AMOUNT PAID', 124, 378);

  ctx.fillStyle = '#0F172A';
  ctx.font = 'bold 54px monospace';
  ctx.fillText(data.amountFormatted, 124, 446);

  // Detail rows (strictly excluding merchant VPA)
  const rows: Array<[string, string]> = [
    ['Order ID', data.orderId],
    ['Payment Ref', data.transactionRef],
    ['Gateway Transaction ID', data.gatewayTxnId || data.transactionRef],
    ['Bank UTR Reference', data.bankUtr || 'Confirmed'],
    ['Payment Time', data.paidAtFormatted],
    ['Payment Method', data.paymentMethod || 'UPI'],
    ['Verification Status', data.verificationStatus || 'VERIFIED & SETTLED'],
  ];

  let y = 540;
  for (let i = 0; i < rows.length; i += 1) {
    const [label, value] = rows[i];
    ctx.fillStyle = '#64748B';
    ctx.font = '600 21px sans-serif';
    ctx.fillText(label, 96, y);

    ctx.fillStyle = label === 'Bank UTR Reference' || label === 'Verification Status' ? '#047857' : '#0F172A';
    ctx.font = 'bold 21px monospace';
    const textWidth = ctx.measureText(value).width;
    ctx.fillText(value, Math.max(380, width - 96 - textWidth), y);

    if (i < rows.length - 1) {
      ctx.strokeStyle = '#E2E8F0';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(96, y + 24);
      ctx.lineTo(width - 96, y + 24);
      ctx.stroke();
    }
    y += 66;
  }

  // Footer
  ctx.fillStyle = '#64748B';
  ctx.font = '500 18px sans-serif';
  ctx.fillText('Official Payment Receipt • Secured by Xorvila Pay', 96, height - 86);

  const dataUrl = canvas.toDataURL('image/png');
  const link = document.createElement('a');
  link.href = dataUrl;
  link.download = `Xorvila_Receipt_${data.orderId.replace(/[^A-Za-z0-9-_]/g, '_')}.png`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  return true;
}
