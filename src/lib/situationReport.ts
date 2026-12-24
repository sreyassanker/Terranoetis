/**
 * One-page situation report (PDF).
 *
 * The app already exported the chat transcript, but not the thing a user
 * actually needs to hand over: what is on the screen right now — the map image,
 * the active layers, the camera position, the time — plus the AI summary.
 */
import { jsPDF } from 'jspdf';
import { formatIST } from '@/lib/formatTime';

export interface SituationReportInput {
  /** Title line, e.g. "Situation Report — Gujarat". */
  title?: string;
  /** One line under the title, e.g. the study area or region name. */
  subtitle?: string;
  /** Map capture as a data URL (PNG). Optional: some browsers block capture. */
  mapImageDataUrl?: string | null;
  /** Active layer labels, with their category if known. */
  layers: Array<{ label: string; category?: string }>;
  /** Camera / view details. */
  view?: { lat: number; lon: number; heightKm: number } | null;
  /** Time shown on the timeline, if the user picked one. */
  dataTime?: string | null;
  /** AI summary text (usually the last assistant answer). */
  summary?: string;
  /** Which model wrote the summary. */
  model?: string | null;
}

const INK: [number, number, number] = [26, 32, 44];
const INK_LIGHT: [number, number, number] = [100, 116, 139];
const INK_FAINT: [number, number, number] = [203, 213, 225];
const BRAND: [number, number, number] = [79, 70, 229];

const MARGIN = 44;
const PW = 595.28;
const PH = 841.89;
const CW = PW - MARGIN * 2;

function clean(text: string, max = 2600): string {
  return text
    .replace(/```[\w]*\n([\s\S]*?)```/g, (_, code: string) => `\n${code.trim()}\n`)
    .replace(/## (COMMANDS|TOOL_CALLS)[\s\S]*$/g, '')
    .replace(/\[ARTIFACT:\w+:\d+\]/g, '[artifact]')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^[-*]\s+/gm, '• ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, max);
}

export function buildSituationReportFilename(title?: string): string {
  const base = (title || 'situation-report').replace(/[^a-z0-9]+/gi, '-').toLowerCase().replace(/^-|-$/g, '');
  return `${base || 'situation-report'}-${new Date().toISOString().slice(0, 10)}.pdf`;
}

/** Draws the one-page report and returns the jsPDF document. */
export function buildSituationReportPDF(input: SituationReportInput): jsPDF {
  const doc = new jsPDF({ unit: 'pt', format: 'a4' });
  const now = formatIST(new Date(), { dateStyle: 'medium', timeStyle: 'short' });

  // Top brand rule
  doc.setFillColor(...BRAND);
  doc.rect(0, 0, PW, 3, 'F');

  let y = MARGIN;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(17);
  doc.setTextColor(...INK);
  doc.text(input.title || 'Situation Report', MARGIN, y);
  y += 18;

  if (input.subtitle) {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(10);
    doc.setTextColor(...INK_LIGHT);
    doc.text(input.subtitle, MARGIN, y);
    y += 14;
  }

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  doc.setTextColor(...INK_LIGHT);
  const meta = [`${now} IST`];
  if (input.model) meta.push(`summary: ${input.model}`);
  doc.text(meta.join('  •  '), MARGIN, y);
  y += 8;
  doc.setDrawColor(...BRAND);
  doc.setLineWidth(0.8);
  doc.line(MARGIN, y, PW - MARGIN, y);
  y += 12;

  // Map capture
  if (input.mapImageDataUrl) {
    try {
      const props = doc.getImageProperties(input.mapImageDataUrl);
      const maxH = 250;
      const w = Math.min(CW, props.width);
      const h = Math.min(maxH, (props.height / props.width) * w);
      doc.addImage(input.mapImageDataUrl, 'PNG', MARGIN, y, w, h, undefined, 'FAST');
      y += h + 6;
      doc.setFont('helvetica', 'italic');
      doc.setFontSize(7);
      doc.setTextColor(...INK_LIGHT);
      doc.text('Map captured at export time', MARGIN, y);
      y += 12;
    } catch {
      // Some webviews refuse to read back the WebGL canvas; skip quietly.
    }
  }

  // View + time
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  doc.setTextColor(...INK);
  const parts: string[] = [];
  if (input.view) {
    parts.push(`Center ${input.view.lat.toFixed(3)}, ${input.view.lon.toFixed(3)}`);
    parts.push(`Altitude ${Math.round(input.view.heightKm)} km`);
  }
  if (input.dataTime) parts.push(`Data time ${input.dataTime}`);
  if (parts.length) {
    doc.text(parts.join('   |   '), MARGIN, y);
    y += 14;
  }

  // Active layers
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9);
  doc.setTextColor(...INK);
  doc.text(`Active layers (${input.layers.length})`, MARGIN, y);
  y += 12;

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  doc.setTextColor(...INK_LIGHT);
  if (input.layers.length === 0) {
    doc.text('No layers active.', MARGIN, y);
    y += 12;
  } else {
    const names = input.layers.map(l => (l.category ? `${l.label} (${l.category})` : l.label));
    const lines = doc.splitTextToSize(names.join('  •  '), CW) as string[];
    for (const line of lines) {
      if (y > PH - MARGIN - 160) break;
      doc.text(line, MARGIN, y);
      y += 11;
    }
  }

  y += 6;
  doc.setDrawColor(...INK_FAINT);
  doc.setLineWidth(0.4);
  doc.line(MARGIN, y, PW - MARGIN, y);
  y += 14;

  // AI summary
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9);
  doc.setTextColor(...INK);
  doc.text('AI summary', MARGIN, y);
  y += 13;

  const summary = input.summary ? clean(input.summary) : '';
  if (!summary) {
    doc.setFont('helvetica', 'italic');
    doc.setFontSize(8.5);
    doc.setTextColor(...INK_LIGHT);
    doc.text('No AI summary yet — ask a question, then export again.', MARGIN, y);
    y += 12;
  } else {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    doc.setTextColor(...INK);
    const lines = doc.splitTextToSize(summary, CW) as string[];
    const limit = PH - MARGIN - 40;
    for (const line of lines) {
      if (y > limit) {
        doc.setFont('helvetica', 'italic');
        doc.setTextColor(...INK_LIGHT);
        doc.setFontSize(8);
        doc.text('… summary cut at one page. Export the full conversation for the rest.', MARGIN, y);
        break;
      }
      doc.text(line, MARGIN, y);
      y += 12;
    }
  }

  // Footer
  const fy = PH - 28;
  doc.setDrawColor(...INK_FAINT);
  doc.setLineWidth(0.4);
  doc.line(MARGIN, fy, PW - MARGIN, fy);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7);
  doc.setTextColor(...INK_LIGHT);
  doc.text('Terranoetis — situation report', MARGIN, fy + 12);
  doc.text(`Page 1 of 1  •  ${now} IST`, PW - MARGIN, fy + 12, { align: 'right' });

  return doc;
}

/** Builds, saves locally, and hands the PDF to the desktop save route. */
export function exportSituationReport(input: SituationReportInput): string {
  const doc = buildSituationReportPDF(input);
  const filename = buildSituationReportFilename(input.title);
  try {
    const dataUri = doc.output('datauristring');
    const dataBase64 = dataUri ? dataUri.split(',')[1] : null;
    if (dataBase64) {
      void fetch('/api/save-download', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename, dataBase64, open: true }),
      }).catch(() => {});
    }
  } catch { /* ignore */ }
  try {
    doc.save(filename);
  } catch { /* headless */ }
  return filename;
}
