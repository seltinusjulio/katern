import { PDFDocument, PDFEmbeddedPage, rgb } from 'pdf-lib';
import * as pdfjsLib from 'pdfjs-dist';
import { ImpositionPageInfo, ImpositionResult, PageCropBox } from '../types/booklet';
import { detectPageCropBox } from './autoCrop';
import {
  COVER_STAPLE_DOT_PDF_RGB,
  COVER_STAPLE_DOT_POSITIONS,
  COVER_STAPLE_DOT_RADIUS_PT,
  shouldRenderCoverStapleDots,
} from './coverStapleDots';

// Standard A4 landscape dimensions in PostScript points (72 points = 1 inch)
// 297 mm = 841.89 pt, 210 mm = 595.28 pt
export const A4_WIDTH_PT = 841.89;
export const A4_HEIGHT_PT = 595.28;
export const A4_HALF_WIDTH_PT = A4_WIDTH_PT / 2; // 420.945 pt (Exact A5 width)
const MM_TO_PT = 72 / 25.4;

const getPdfjsAssetBase = (): string => {
  const base = (import.meta.env?.BASE_URL || '/').trim();
  return base.endsWith('/') ? base : `${base}/`;
};

/**
 * Resolves the effective physical source page dimensions in PostScript points
 * taking the user's selected sourceDimensionPreset (or custom mm) and any
 * auto-crop fraction into account.
 */
export function resolveTargetSourceSizePt(
  options: ImpositionResult['options'],
  actualWidthPt: number,
  actualHeightPt: number,
  cropRatioX: number = 1,
  cropRatioY: number = 1
): { widthPt: number; heightPt: number } {
  const safeActualW = Math.max(1, actualWidthPt);
  const safeActualH = Math.max(1, actualHeightPt);
  const preset = options.sourceDimensionPreset || 'auto';

  if (preset === 'auto') {
    return { widthPt: safeActualW, heightPt: safeActualH };
  }

  let baseWidthMm = 148;
  let baseHeightMm = 210;

  if (preset === 'a5') {
    baseWidthMm = 148;
    baseHeightMm = 210;
  } else if (preset === 'half-letter') {
    baseWidthMm = 139.7;
    baseHeightMm = 215.9;
  } else if (preset === 'a4') {
    baseWidthMm = 210;
    baseHeightMm = 297;
  } else if (preset === 'letter') {
    baseWidthMm = 215.9;
    baseHeightMm = 279.4;
  } else if (preset === 'custom') {
    baseWidthMm = Math.max(10, options.customSourceWidthMm || 148);
    baseHeightMm = Math.max(10, options.customSourceHeightMm || 210);
  }

  return {
    widthPt: Math.max(1, baseWidthMm * MM_TO_PT * cropRatioX),
    heightPt: Math.max(1, baseHeightMm * MM_TO_PT * cropRatioY),
  };
}

export interface GeneratePdfOptions {
  mode?: 'all' | 'odd-only' | 'even-only';
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pdfjsDoc?: any; // optional loaded PDFDocumentProxy from pdfjs-dist for image compression
  onProgress?: (progressText: string, percentage?: number) => void;
}

/**
 * Renders a PDF page to optimized JPEG bytes using an offscreen canvas with optional crop box.
 * Returned `width` and `height` are always in unscaled PDF points (72 DPI) so sizing math
 * matches vector embedding consistently.
 */
async function renderPageToOptimizedJpg(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pdfjsDoc: any,
  pageNumber: number,
  scale: number,
  quality: number,
  cropBox?: PageCropBox | null
): Promise<{
  bytes: Uint8Array;
  width: number;
  height: number;
  cropRatioX: number;
  cropRatioY: number;
}> {
  const page = await pdfjsDoc.getPage(pageNumber);
  const unscaledViewport = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale });

  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.floor(viewport.width));
  canvas.height = Math.max(1, Math.floor(viewport.height));

  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) throw new Error('Cannot get 2d canvas context');

  // Solid white background
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await (page.render as any)({
    canvasContext: ctx,
    viewport,
  }).promise;

  let finalCanvas = canvas;
  let finalWidthPt = unscaledViewport.width || viewport.width / scale;
  let finalHeightPt = unscaledViewport.height || viewport.height / scale;
  let cropRatioX = 1;
  let cropRatioY = 1;

  if (cropBox && cropBox.hasCropped) {
    const px = (cropBox.x / cropBox.originalWidth) * canvas.width;
    const pw = (cropBox.width / cropBox.originalWidth) * canvas.width;
    const py =
      ((cropBox.originalHeight - (cropBox.y + cropBox.height)) / cropBox.originalHeight) *
      canvas.height;
    const ph = (cropBox.height / cropBox.originalHeight) * canvas.height;

    const croppedCanvas = document.createElement('canvas');
    croppedCanvas.width = Math.max(10, Math.floor(pw));
    croppedCanvas.height = Math.max(10, Math.floor(ph));
    const cropCtx = croppedCanvas.getContext('2d', { alpha: false });
    if (cropCtx) {
      cropCtx.fillStyle = '#FFFFFF';
      cropCtx.fillRect(0, 0, croppedCanvas.width, croppedCanvas.height);
      cropCtx.drawImage(canvas, px, py, pw, ph, 0, 0, croppedCanvas.width, croppedCanvas.height);
      finalCanvas = croppedCanvas;
      finalWidthPt = cropBox.width;
      finalHeightPt = cropBox.height;
      cropRatioX = cropBox.originalWidth > 0 ? cropBox.width / cropBox.originalWidth : 1;
      cropRatioY = cropBox.originalHeight > 0 ? cropBox.height / cropBox.originalHeight : 1;
    }
  }

  const blob = await new Promise<Blob | null>((resolve) =>
    finalCanvas.toBlob((b) => resolve(b), 'image/jpeg', quality)
  );

  if (!blob) throw new Error('Failed to encode page to JPEG');
  const buffer = await blob.arrayBuffer();

  return {
    bytes: new Uint8Array(buffer),
    width: finalWidthPt,
    height: finalHeightPt,
    cropRatioX,
    cropRatioY,
  };
}

/**
 * Builds the imposed A4 Landscape PDF using pdf-lib with custom margins, gutter,
 * source dimension presets, scale options, auto-crop of white margins, and image
 * optimization compression techniques.
 */
export async function generateBookletPdf(
  sourcePdfBytes: Uint8Array | ArrayBuffer,
  imposition: ImpositionResult,
  exportOptions: GeneratePdfOptions = { mode: 'all' }
): Promise<Uint8Array> {
  const srcDoc = await PDFDocument.load(sourcePdfBytes, { ignoreEncryption: true });
  const outDoc = await PDFDocument.create();

  // Convert margin mm to points (1 inch = 25.4 mm = 72 pt)
  const outerMarginMm = imposition.options.outerMarginMm ?? imposition.options.marginMm ?? 3;
  const gutterMarginMm = imposition.options.gutterMarginMm ?? 2;

  const outerMarginPt = outerMarginMm * MM_TO_PT;
  const gutterMarginPt = gutterMarginMm * MM_TO_PT;

  // Available slot dimensions taking outer margin and spine gutter into account
  const slotWidth = Math.max(10, A4_HALF_WIDTH_PT - outerMarginPt - gutterMarginPt);
  const slotHeight = Math.max(10, A4_HEIGHT_PT - outerMarginPt * 2);

  const compressionLevel = imposition.options.compressionLevel || 'standard';
  const autoCropEnabled = Boolean(imposition.options.autoCropWhiteMargins);

  // Ensure pdfjsDoc is available if image optimization or auto-crop is requested
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let pdfjsDoc = exportOptions.pdfjsDoc;
  let ownsPdfjsDoc = false;
  if (!pdfjsDoc && (compressionLevel === 'balanced' || compressionLevel === 'compact' || autoCropEnabled)) {
    try {
      const copyBytes =
        sourcePdfBytes instanceof Uint8Array
          ? sourcePdfBytes.slice()
          : new Uint8Array(sourcePdfBytes).slice();
      const assetBase = getPdfjsAssetBase();
      const task = pdfjsLib.getDocument({
        data: copyBytes,
        cMapUrl: `${assetBase}pdfjs/cmaps/`,
        cMapPacked: true,
        standardFontDataUrl: `${assetBase}pdfjs/standard_fonts/`,
      });
      pdfjsDoc = await task.promise;
      ownsPdfjsDoc = true;
    } catch (e) {
      console.warn('Could not load pdfjsDoc for optimization/autocrop:', e);
    }
  }

  try {
  const shouldOptimizeImages =
    (compressionLevel === 'balanced' || compressionLevel === 'compact') && Boolean(pdfjsDoc);

  // Resolution and quality tuning based on chosen compression level
  // Balanced: ~200 DPI scale (2.0), quality 0.88 -> visually indistinguishable when printed, 50-70% size reduction
  // Compact: ~150 DPI scale (1.5), quality 0.76 -> ultra lightweight
  const renderScale = compressionLevel === 'compact' ? 1.5 : 2.0;
  const jpegQuality = compressionLevel === 'compact' ? 0.76 : 0.88;

  // Cache embedded elements per page
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const embeddedElementsMap = new Map<number, any>();

  const embedVectorPage = async (pageNumber: number, cropBox: PageCropBox | null) => {
    const srcPage = srcDoc.getPage(pageNumber - 1);
    let embedded: PDFEmbeddedPage;
    let width = srcPage.getWidth();
    let height = srcPage.getHeight();
    let cropRatioX = 1;
    let cropRatioY = 1;

    if (cropBox && cropBox.hasCropped) {
      embedded = await outDoc.embedPage(srcPage, {
        left: cropBox.x,
        bottom: cropBox.y,
        right: cropBox.x + cropBox.width,
        top: cropBox.y + cropBox.height,
      });
      width = cropBox.width;
      height = cropBox.height;
      cropRatioX = cropBox.originalWidth > 0 ? cropBox.width / cropBox.originalWidth : 1;
      cropRatioY = cropBox.originalHeight > 0 ? cropBox.height / cropBox.originalHeight : 1;
    } else {
      embedded = await outDoc.embedPage(srcPage);
      width = embedded.width;
      height = embedded.height;
    }

    return {
      type: 'page',
      drawable: embedded,
      width,
      height,
      cropRatioX,
      cropRatioY,
    };
  };

  const getPageDrawable = async (pageNumber: number) => {
    if (!embeddedElementsMap.has(pageNumber)) {
      let cropBox: PageCropBox | null = null;
      if (autoCropEnabled && pdfjsDoc) {
        try {
          if (exportOptions.onProgress) {
            exportOptions.onProgress(`Mendeteksi margin putih halaman ${pageNumber}...`);
          }
          const pageProxy = await pdfjsDoc.getPage(pageNumber);
          cropBox = await detectPageCropBox(
            pageProxy,
            imposition.metadata.filename,
            pageNumber,
            imposition.options.cropPaddingMm ?? 3,
            imposition.options.cropThreshold ?? 245
          );
        } catch (err) {
          console.warn(`Gagal memotong margin halaman ${pageNumber}:`, err);
        }
      }

      if (shouldOptimizeImages) {
        try {
          if (exportOptions.onProgress) {
            exportOptions.onProgress(`Mengompresi gambar halaman ${pageNumber}...`);
          }
          const { bytes, width, height, cropRatioX, cropRatioY } = await renderPageToOptimizedJpg(
            pdfjsDoc,
            pageNumber,
            renderScale,
            jpegQuality,
            cropBox
          );
          const embeddedJpg = await outDoc.embedJpg(bytes);
          embeddedElementsMap.set(pageNumber, {
            type: 'image',
            drawable: embeddedJpg,
            width,
            height,
            cropRatioX,
            cropRatioY,
          });
        } catch (err) {
          console.warn('Image optimization fallback to vector embed:', err);
          embeddedElementsMap.set(pageNumber, await embedVectorPage(pageNumber, cropBox));
        }
      } else {
        embeddedElementsMap.set(pageNumber, await embedVectorPage(pageNumber, cropBox));
      }
    }
    return embeddedElementsMap.get(pageNumber);
  };

  const drawPageInSlot = async (
    targetPage: ReturnType<typeof outDoc.addPage>,
    pageInfo: ImpositionPageInfo,
    isRightSlot: boolean
  ) => {
    if (pageInfo.isBlank || pageInfo.pageNumber === null) {
      // White space for blank page
      return;
    }

    const item = await getPageDrawable(pageInfo.pageNumber);
    const { widthPt: refWidth, heightPt: refHeight } = resolveTargetSourceSizePt(
      imposition.options,
      item.width,
      item.height,
      item.cropRatioX ?? 1,
      item.cropRatioY ?? 1
    );

    // Calculate target drawn dimensions in points for both vector and rasterized pages
    let scaledWidth = refWidth;
    let scaledHeight = refHeight;
    if (imposition.options.scaleMode !== 'actual') {
      const fitScale = Math.min(slotWidth / refWidth, slotHeight / refHeight);
      scaledWidth = refWidth * fitScale;
      scaledHeight = refHeight * fitScale;
    }

    const slotOriginX = isRightSlot ? A4_HALF_WIDTH_PT + gutterMarginPt : outerMarginPt;
    const slotOriginY = outerMarginPt;

    // Horizontal alignment
    const alignment = imposition.options.alignment || 'center';
    let posX = slotOriginX + (slotWidth - scaledWidth) / 2;

    if (alignment === 'spine') {
      posX = isRightSlot ? slotOriginX : slotOriginX + (slotWidth - scaledWidth);
    } else if (alignment === 'outer') {
      posX = isRightSlot ? slotOriginX + (slotWidth - scaledWidth) : slotOriginX;
    }

    // Vertical alignment (centered within slot)
    const posY = slotOriginY + (slotHeight - scaledHeight) / 2;

    if (item.type === 'image') {
      targetPage.drawImage(item.drawable, {
        x: posX,
        y: posY,
        width: scaledWidth,
        height: scaledHeight,
      });
    } else {
      targetPage.drawPage(item.drawable, {
        x: posX,
        y: posY,
        xScale: scaledWidth / Math.max(1, item.width),
        yScale: scaledHeight / Math.max(1, item.height),
      });
    }
  };

  const drawFoldGuides = (targetPage: ReturnType<typeof outDoc.addPage>) => {
    if (!imposition.options.showFoldLine) return;

    const spineX = A4_HALF_WIDTH_PT;
    const guideColor = rgb(0.75, 0.75, 0.78);

    // Top tick mark
    targetPage.drawLine({
      start: { x: spineX, y: A4_HEIGHT_PT },
      end: { x: spineX, y: A4_HEIGHT_PT - 8 },
      thickness: 0.5,
      color: guideColor,
    });

    // Bottom tick mark
    targetPage.drawLine({
      start: { x: spineX, y: 0 },
      end: { x: spineX, y: 8 },
      thickness: 0.5,
      color: guideColor,
    });

    // Center dashed spine line
    targetPage.drawLine({
      start: { x: spineX, y: 12 },
      end: { x: spineX, y: A4_HEIGHT_PT - 12 },
      thickness: 0.35,
      color: rgb(0.85, 0.85, 0.88),
      dashArray: [3, 4],
    });
  };

  const drawCoverStapleDots = (
    targetPage: ReturnType<typeof outDoc.addPage>,
    sheetNumber: number,
    side: 'front' | 'back'
  ) => {
    if (!shouldRenderCoverStapleDots(sheetNumber, side, imposition.options.showCoverStapleDots)) {
      return;
    }

    const spineX = A4_HALF_WIDTH_PT;
    const dotColor = rgb(
      COVER_STAPLE_DOT_PDF_RGB.r,
      COVER_STAPLE_DOT_PDF_RGB.g,
      COVER_STAPLE_DOT_PDF_RGB.b
    );

    for (const dot of COVER_STAPLE_DOT_POSITIONS) {
      targetPage.drawCircle({
        x: spineX,
        y: dot.yPtFromBottom,
        size: COVER_STAPLE_DOT_RADIUS_PT,
        color: dotColor,
        borderWidth: 0,
      });
    }
  };

  let sheetIdx = 0;
  const totalSheets = imposition.sheets.length;
  for (const sheet of imposition.sheets) {
    sheetIdx++;
    const currentPercent = Math.min(92, Math.round(((sheetIdx - 0.5) / totalSheets) * 90));
    if (exportOptions.onProgress) {
      exportOptions.onProgress(
        `Menyusun lembar ${sheetIdx} dari ${totalSheets}...`,
        currentPercent
      );
    }

    const shouldAddFront = exportOptions.mode === 'all' || exportOptions.mode === 'odd-only';
    const shouldAddBack = exportOptions.mode === 'all' || exportOptions.mode === 'even-only';

    // 1. Sisi Depan (Muka)
    if (shouldAddFront) {
      const frontPage = outDoc.addPage([A4_WIDTH_PT, A4_HEIGHT_PT]);
      await drawPageInSlot(frontPage, sheet.front.leftPage, false);
      await drawPageInSlot(frontPage, sheet.front.rightPage, true);
      drawFoldGuides(frontPage);
      drawCoverStapleDots(frontPage, sheet.sheetNumber, 'front');
    }

    // 2. Sisi Belakang
    if (shouldAddBack) {
      const backPage = outDoc.addPage([A4_WIDTH_PT, A4_HEIGHT_PT]);
      await drawPageInSlot(backPage, sheet.back.leftPage, false);
      await drawPageInSlot(backPage, sheet.back.rightPage, true);
      drawFoldGuides(backPage);
      drawCoverStapleDots(backPage, sheet.sheetNumber, 'back');
    }
  }

  // Set standard PDF metadata
  outDoc.setTitle(`Booklet - ${imposition.metadata.filename}`);
  outDoc.setProducer('Katern PDF Booklet Converter (Client-side)');

  if (exportOptions.onProgress) {
    exportOptions.onProgress('Mengompresi struktur berkas PDF...', 95);
  }

  // Save with Object Streams compression unless 'none' is chosen
  const useObjectStreams = compressionLevel !== 'none';
  const savedPdfBytes = await outDoc.save({ useObjectStreams });

  if (exportOptions.onProgress) {
    exportOptions.onProgress('Selesai membuat berkas booklet!', 100);
  }

  return savedPdfBytes;
  } finally {
    if (ownsPdfjsDoc && pdfjsDoc && typeof pdfjsDoc.destroy === 'function') {
      await Promise.resolve(pdfjsDoc.destroy()).catch(() => {});
    }
  }
}
