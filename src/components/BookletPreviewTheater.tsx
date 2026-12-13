import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import {
  ArrowLeft,
  BookOpen,
  Box,
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  FolderOpen,
  Keyboard,
  Maximize2,
  Minimize2,
  Moon,
  SlidersHorizontal,
  Sun,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { BatchItem, ImpositionResult, PageCropBox } from '../types/booklet';
import { renderPageThumbnail } from '../utils/pdfRenderer';
import { detectPageCropBox } from '../utils/autoCrop';
import { COVER_STAPLE_DOT_POSITIONS } from '../utils/coverStapleDots';
import { useTheme } from '../context/ThemeContext';
import { Flipbook3DViewer } from './Flipbook3DViewer';

interface BookletPreviewTheaterProps {
  imposition: ImpositionResult;
  pdfDocument: pdfjsLib.PDFDocumentProxy | null;
  batchItems?: BatchItem[];
  activeItemId?: string;
  onSelectItem?: (id: string) => void;
  onOpenFiles?: (files: File[]) => void;
  onExitToPrintMode: () => void;
  initialDisplayMode?: 'spread' | 'flipbook';
}

interface TheaterLeaf {
  leafIndex: number;
  frontPage: number | null;
  backPage: number | null;
  frontIsCover: boolean;
  backIsBackCover: boolean;
}

const MIN_ZOOM = 50;
const MAX_ZOOM = 200;
const ZOOM_STEP = 25;
const WHEEL_TURN_THRESHOLD = 24;
const WHEEL_COOLDOWN_MS = 260;
const WHEEL_ACCUM_RESET_MS = 140;

const SHORTCUTS: { keys: string; desc: string }[] = [
  { keys: '→ / Space / J / PgDn', desc: 'Halaman atau spread berikutnya' },
  { keys: '← / Shift+Space / K / PgUp', desc: 'Halaman atau spread sebelumnya' },
  { keys: 'Scroll Mouse', desc: 'Gulir ke bawah / atas untuk pindah halaman (zoom ≤ 100%)' },
  { keys: 'Home / End', desc: 'Lompat ke Sampul Depan / Sampul Belakang' },
  { keys: '1 / 2 atau V', desc: 'Beralih antara Spread Baca 2D dan Flipbook 3D' },
  { keys: '+ / - / 0', desc: 'Perbesar, perkecil, atau reset zoom 100%' },
  { keys: 'H', desc: 'Sembunyikan atau tampilkan bilah kontrol tipis' },
  { keys: 'F', desc: 'Masuk atau keluar Layar Penuh sistem (Fullscreen)' },
  { keys: '?', desc: 'Buka atau tutup panduan pintasan keyboard' },
  { keys: 'Esc', desc: 'Tutup panduan → munculkan bar → keluar Fullscreen → kembali ke Mode Cetak' },
];

/**
 * Full-Viewport Preview-Only Theater for reading and inspecting booklet layout
 * without export, print, or margin-configuration clutter.
 */
export const BookletPreviewTheater: React.FC<BookletPreviewTheaterProps> = ({
  imposition,
  pdfDocument,
  batchItems = [],
  activeItemId,
  onSelectItem,
  onOpenFiles,
  onExitToPrintMode,
  initialDisplayMode = 'spread',
}) => {
  const { theme, toggleTheme } = useTheme();
  const paddedCount = imposition.metadata.paddedPageCount;
  const originalCount = imposition.metadata.originalPageCount;
  const totalLeaves = Math.max(1, paddedCount / 2);

  // Unified synced spread/flipbook index:
  // 0 = front cover, 1..totalLeaves-1 = open spread, totalLeaves = back cover
  const [spreadIndex, setSpreadIndex] = useState<number>(0);
  const [displayMode, setDisplayMode] = useState<'spread' | 'flipbook'>(initialDisplayMode);
  const [zoomLevel, setZoomLevel] = useState<number>(100);
  const [flipTilt, setFlipTilt] = useState<number>(12);
  const [barsHidden, setBarsHidden] = useState<boolean>(false);
  const [showShortcutHelp, setShowShortcutHelp] = useState<boolean>(false);
  const [isNativeFullscreen, setIsNativeFullscreen] = useState<boolean>(() =>
    typeof document !== 'undefined' ? Boolean(document.fullscreenElement) : false
  );

  // High-resolution rendered page thumbnails cache
  const [thumbnails, setThumbnails] = useState<Record<string, string>>({});
  const [cropBoxes, setCropBoxes] = useState<Record<number, PageCropBox>>({});
  const thumbnailsRef = useRef(thumbnails);
  const cropBoxesRef = useRef(cropBoxes);
  thumbnailsRef.current = thumbnails;
  cropBoxesRef.current = cropBoxes;

  // Refs for DOM fullscreen, file input, and drag-to-pan
  const theaterRef = useRef<HTMLDivElement>(null);
  const stageScrollRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isPanning, setIsPanning] = useState(false);
  const panStateRef = useRef({
    active: false,
    moved: false,
    startX: 0,
    startY: 0,
    scrollLeft: 0,
    scrollTop: 0,
  });
  const wheelStateRef = useRef({
    accumDelta: 0,
    lastEventAt: 0,
    lastTurnAt: 0,
  });

  // Build ordered booklet leaves using the imposition's virtual index sequence
  const leaves: TheaterLeaf[] = useMemo(() => {
    const virtualMap = new Map<
      number,
      { pageNumber: number | null; isCover: boolean; isBackCover: boolean }
    >();
    imposition.sheets.forEach((sheet) => {
      [
        sheet.front.leftPage,
        sheet.front.rightPage,
        sheet.back.leftPage,
        sheet.back.rightPage,
      ].forEach((p) => {
        virtualMap.set(p.virtualIndex, {
          pageNumber: p.pageNumber,
          isCover: p.isCover,
          isBackCover: p.isBackCover,
        });
      });
    });

    const list: TheaterLeaf[] = [];
    for (let i = 0; i < totalLeaves; i++) {
      const frontVirtual = i * 2 + 1;
      const backVirtual = i * 2 + 2;
      const frontInfo = virtualMap.get(frontVirtual);
      const backInfo = virtualMap.get(backVirtual);

      list.push({
        leafIndex: i,
        frontPage: frontInfo?.pageNumber ?? (frontVirtual <= originalCount ? frontVirtual : null),
        backPage: backInfo?.pageNumber ?? (backVirtual <= originalCount ? backVirtual : null),
        frontIsCover: Boolean(frontInfo?.isCover || frontVirtual === 1),
        backIsBackCover: Boolean(backInfo?.isBackCover || backVirtual === paddedCount),
      });
    }
    return list;
  }, [imposition.sheets, totalLeaves, originalCount, paddedCount]);

  // Reset spread & cache when switching documents or crop parameters
  const docResetKey = [
    imposition.metadata.filename,
    paddedCount,
    imposition.options.autoCropWhiteMargins,
    imposition.options.cropPaddingMm,
    imposition.options.cropThreshold,
  ].join('|');
  const lastDocResetKeyRef = useRef(docResetKey);

  useEffect(() => {
    if (lastDocResetKeyRef.current === docResetKey) return;
    lastDocResetKeyRef.current = docResetKey;
    setSpreadIndex(0);
    setZoomLevel(100);
    setThumbnails({});
    setCropBoxes({});
  }, [docResetKey]);

  // Adaptive high-DPI render width for crisp full-screen reading
  const targetThumbWidth = zoomLevel > 125 ? 1400 : 1000;

  // Prefetch current spread ± 2 neighboring spreads for instant page turns
  useEffect(() => {
    if (!pdfDocument || displayMode !== 'spread') return;

    const pagesToRender = new Set<number>();
    const startIdx = Math.max(0, spreadIndex - 2);
    const endIdx = Math.min(totalLeaves, spreadIndex + 2);

    for (let s = startIdx; s <= endIdx; s++) {
      if (s === 0) {
        if (leaves[0]?.frontPage) pagesToRender.add(leaves[0].frontPage);
      } else if (s === totalLeaves) {
        const last = leaves[totalLeaves - 1];
        if (last?.backPage) pagesToRender.add(last.backPage);
      } else {
        const leftLeaf = leaves[s - 1];
        const rightLeaf = leaves[s];
        if (leftLeaf?.backPage) pagesToRender.add(leftLeaf.backPage);
        if (rightLeaf?.frontPage) pagesToRender.add(rightLeaf.frontPage);
      }
    }

    let cancelled = false;

    pagesToRender.forEach(async (pNum) => {
      const thumbKey = `${pNum}_${targetThumbWidth}`;
      if (thumbnailsRef.current[thumbKey]) return;

      let cropBox: PageCropBox | undefined = cropBoxesRef.current[pNum];
      if (imposition.options.autoCropWhiteMargins && !cropBox) {
        try {
          const pageProxy = await pdfDocument.getPage(pNum);
          cropBox = await detectPageCropBox(
            pageProxy,
            imposition.metadata.filename,
            pNum,
            imposition.options.cropPaddingMm ?? 3,
            imposition.options.cropThreshold ?? 245
          );
          if (!cancelled && cropBox) {
            setCropBoxes((prev) => ({ ...prev, [pNum]: cropBox! }));
          }
        } catch {
          // Ignore individual page crop failures
        }
      }

      const url = await renderPageThumbnail(pdfDocument, pNum, targetThumbWidth, cropBox);
      if (!cancelled && url) {
        setThumbnails((prev) => ({ ...prev, [thumbKey]: url }));
      }
    });

    return () => {
      cancelled = true;
    };
  }, [
    pdfDocument,
    displayMode,
    spreadIndex,
    totalLeaves,
    leaves,
    targetThumbWidth,
    imposition.metadata.filename,
    imposition.options.autoCropWhiteMargins,
    imposition.options.cropPaddingMm,
    imposition.options.cropThreshold,
  ]);

  const getThumbUrl = (pageNum: number | null): string | null => {
    if (!pageNum) return null;
    return thumbnails[`${pageNum}_${targetThumbWidth}`] || thumbnails[`${pageNum}_1000`] || null;
  };

  // Navigation actions
  const handleNext = useCallback(() => {
    setSpreadIndex((prev) => Math.min(totalLeaves, prev + 1));
  }, [totalLeaves]);

  const handlePrev = useCallback(() => {
    setSpreadIndex((prev) => Math.max(0, prev - 1));
  }, []);

  const handleFirst = useCallback(() => setSpreadIndex(0), []);
  const handleLast = useCallback(() => setSpreadIndex(totalLeaves), [totalLeaves]);

  const handleZoomIn = useCallback(() => {
    setZoomLevel((prev) => Math.min(MAX_ZOOM, prev + ZOOM_STEP));
  }, []);

  const handleZoomOut = useCallback(() => {
    setZoomLevel((prev) => Math.max(MIN_ZOOM, prev - ZOOM_STEP));
  }, []);

  const handleZoomReset = useCallback(() => {
    setZoomLevel(100);
  }, []);

  // Native Browser Fullscreen API sync
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onFsChange = () => {
      setIsNativeFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  const toggleNativeFullscreen = useCallback(async () => {
    if (typeof document === 'undefined') return;
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        const target = theaterRef.current || document.documentElement;
        if (typeof target.requestFullscreen === 'function') {
          await target.requestFullscreen();
        }
      }
    } catch {
      // Gracefully ignore when browser/iframe policy blocks native fullscreen
    }
  }, []);

  // Cleanly exit native fullscreen when leaving theater
  const handleExitTheater = useCallback(() => {
    if (typeof document !== 'undefined' && document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    }
    onExitToPrintMode();
  }, [onExitToPrintMode]);

  // Lock body scroll while full-viewport theater is mounted
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, []);

  // Global keyboard controller
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tagName = target?.tagName;
      const isTextInput =
        tagName === 'TEXTAREA' ||
        tagName === 'SELECT' ||
        Boolean(target?.isContentEditable) ||
        (tagName === 'INPUT' && (target as HTMLInputElement).type !== 'range');

      if (isTextInput) return;

      // Ignore system modifier combos (Ctrl/Cmd/Alt) except Shift+Space and ?
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      const isRangeInput = tagName === 'INPUT' && (target as HTMLInputElement).type === 'range';

      switch (e.key) {
        case 'ArrowRight':
          if (isRangeInput) return;
          e.preventDefault();
          handleNext();
          break;
        case 'ArrowLeft':
          if (isRangeInput) return;
          e.preventDefault();
          handlePrev();
          break;
        case 'PageDown':
        case 'j':
        case 'J':
          e.preventDefault();
          handleNext();
          break;
        case 'PageUp':
        case 'k':
        case 'K':
          e.preventDefault();
          handlePrev();
          break;
        case ' ':
          e.preventDefault();
          if (e.shiftKey) {
            handlePrev();
          } else {
            handleNext();
          }
          break;
        case 'Home':
          e.preventDefault();
          handleFirst();
          break;
        case 'End':
          e.preventDefault();
          handleLast();
          break;
        case '1':
          e.preventDefault();
          setDisplayMode('spread');
          break;
        case '2':
          e.preventDefault();
          setDisplayMode('flipbook');
          break;
        case 'v':
        case 'V':
          e.preventDefault();
          setDisplayMode((prev) => (prev === 'spread' ? 'flipbook' : 'spread'));
          break;
        case '+':
        case '=':
          if (displayMode === 'spread') {
            e.preventDefault();
            handleZoomIn();
          }
          break;
        case '-':
        case '_':
          if (displayMode === 'spread') {
            e.preventDefault();
            handleZoomOut();
          }
          break;
        case '0':
          if (displayMode === 'spread') {
            e.preventDefault();
            handleZoomReset();
          }
          break;
        case 'h':
        case 'H':
          e.preventDefault();
          setBarsHidden((prev) => !prev);
          break;
        case 'f':
        case 'F':
          e.preventDefault();
          toggleNativeFullscreen();
          break;
        case '?':
          e.preventDefault();
          setShowShortcutHelp((prev) => !prev);
          break;
        case 'Escape':
          e.preventDefault();
          if (showShortcutHelp) {
            setShowShortcutHelp(false);
          } else if (barsHidden) {
            setBarsHidden(false);
          } else if (typeof document !== 'undefined' && document.fullscreenElement) {
            document.exitFullscreen().catch(() => {});
          } else {
            handleExitTheater();
          }
          break;
        default:
          break;
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    displayMode,
    barsHidden,
    showShortcutHelp,
    handleNext,
    handlePrev,
    handleFirst,
    handleLast,
    handleZoomIn,
    handleZoomOut,
    handleZoomReset,
    toggleNativeFullscreen,
    handleExitTheater,
  ]);

  // Mouse wheel / trackpad scroll page navigation (works in Spread 2D when zoom <= 100% and in Flipbook 3D)
  useEffect(() => {
    const stageEl = stageScrollRef.current;
    if (!stageEl) return;

    const onWheel = (e: WheelEvent) => {
      // Do not intercept while help modal is open or during browser pinch-to-zoom
      if (showShortcutHelp || e.ctrlKey || e.metaKey) return;

      // Preserve native scroll panning when zoomed in during 2D spread reading
      if (displayMode === 'spread' && zoomLevel > 100) return;

      const rawDelta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
      if (rawDelta === 0) return;

      // Normalize wheel delta across pixel (0), line (1), and page (2) modes
      const normalizedDelta =
        e.deltaMode === 1 ? rawDelta * 32 : e.deltaMode === 2 ? rawDelta * 120 : rawDelta;

      if (Math.abs(normalizedDelta) < 2) return;

      e.preventDefault();

      const now = Date.now();
      const state = wheelStateRef.current;

      // Absorb rapid trackpad momentum right after a page turn
      if (now - state.lastTurnAt < WHEEL_COOLDOWN_MS) {
        state.accumDelta = 0;
        state.lastEventAt = now;
        return;
      }

      if (
        now - state.lastEventAt > WHEEL_ACCUM_RESET_MS ||
        (state.accumDelta !== 0 && Math.sign(state.accumDelta) !== Math.sign(normalizedDelta))
      ) {
        state.accumDelta = 0;
      }

      state.lastEventAt = now;
      state.accumDelta += normalizedDelta;

      if (Math.abs(state.accumDelta) >= WHEEL_TURN_THRESHOLD) {
        const direction = state.accumDelta > 0 ? 1 : -1;
        state.accumDelta = 0;
        state.lastTurnAt = now;

        if (direction > 0) {
          handleNext();
        } else {
          handlePrev();
        }
      }
    };

    stageEl.addEventListener('wheel', onWheel, { passive: false });
    return () => stageEl.removeEventListener('wheel', onWheel);
  }, [displayMode, zoomLevel, showShortcutHelp, handleNext, handlePrev]);

  // Drag-to-pan handlers for zoomed 2D spread
  const handlePanStart = (e: React.MouseEvent<HTMLDivElement>) => {
    if (zoomLevel <= 100 || !stageScrollRef.current) return;
    setIsPanning(true);
    panStateRef.current = {
      active: true,
      moved: false,
      startX: e.clientX,
      startY: e.clientY,
      scrollLeft: stageScrollRef.current.scrollLeft,
      scrollTop: stageScrollRef.current.scrollTop,
    };
  };

  const handlePanMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!panStateRef.current.active || !stageScrollRef.current) return;
    const dx = e.clientX - panStateRef.current.startX;
    const dy = e.clientY - panStateRef.current.startY;
    if (Math.abs(dx) > 4 || Math.abs(dy) > 4) {
      panStateRef.current.moved = true;
    }
    stageScrollRef.current.scrollLeft = panStateRef.current.scrollLeft - dx;
    stageScrollRef.current.scrollTop = panStateRef.current.scrollTop - dy;
  };

  const handlePanEnd = () => {
    panStateRef.current.active = false;
    setIsPanning(false);
  };

  // Current spread info
  const isFrontCover = spreadIndex === 0;
  const isBackCover = spreadIndex === totalLeaves;
  const leftPageNum = isFrontCover
    ? null
    : isBackCover
    ? leaves[totalLeaves - 1]?.backPage ?? null
    : leaves[spreadIndex - 1]?.backPage ?? null;
  const rightPageNum = isFrontCover
    ? leaves[0]?.frontPage ?? null
    : isBackCover
    ? null
    : leaves[spreadIndex]?.frontPage ?? null;

  const spreadStatusText = isFrontCover
    ? 'Sampul Depan'
    : isBackCover
    ? 'Sampul Belakang'
    : `Hal ${leftPageNum ?? '∅'} – ${rightPageNum ?? '∅'}`;

  const readyBatchItems = batchItems.filter((it) => it.loadedDoc && it.imposition);

  const outerMarginMm = imposition.options.outerMarginMm ?? 3;
  const gutterMarginMm = imposition.options.gutterMarginMm ?? 2;
  const padOuterPct = Math.min(10, (outerMarginMm / 148.5) * 100);
  const padGutterPct = Math.min(10, (gutterMarginMm / 148.5) * 100);

  const renderSpreadPage = (
    pageNum: number | null,
    side: 'left' | 'right',
    isCoverFace: boolean,
    isBackCoverFace: boolean
  ) => {
    const thumb = getThumbUrl(pageNum);
    const isLeft = side === 'left';

    return (
      <div
        onClick={() => {
          if (zoomLevel > 100 && panStateRef.current.moved) return;
          if (isFrontCover) {
            handleNext();
          } else if (isBackCover) {
            handlePrev();
          } else if (isLeft) {
            handlePrev();
          } else {
            handleNext();
          }
        }}
        title={
          isFrontCover
            ? 'Klik untuk membuka sampul'
            : isBackCover
            ? 'Klik untuk kembali ke halaman sebelumnya'
            : isLeft
            ? 'Klik untuk halaman sebelumnya (←)'
            : 'Klik untuk halaman berikutnya (→)'
        }
        className={`relative w-full h-full bg-white dark:bg-[#191919] flex items-center justify-center overflow-hidden ${
          zoomLevel <= 100 ? 'cursor-pointer' : ''
        }`}
        style={{
          paddingTop: `${padOuterPct}%`,
          paddingBottom: `${padOuterPct}%`,
          paddingLeft: isLeft ? `${padOuterPct}%` : `${padGutterPct}%`,
          paddingRight: isLeft ? `${padGutterPct}%` : `${padOuterPct}%`,
        }}
      >
        {pageNum === null ? (
          <div className="w-full h-full flex flex-col items-center justify-center bg-[#FAFAF8] dark:bg-[#131313] border border-dashed border-neutral-300 dark:border-neutral-700">
            <span className="font-mono text-2xl text-neutral-400">∅</span>
            <span className="text-xs font-medium text-neutral-500 dark:text-neutral-400 mt-1">
              Halaman Kosong
            </span>
          </div>
        ) : thumb ? (
          <img
            src={thumb}
            alt={`Halaman ${pageNum}`}
            draggable={false}
            className="max-w-full max-h-full object-contain select-none"
          />
        ) : (
          <div className="w-full h-full flex flex-col items-center justify-center bg-[#FAFAF8] dark:bg-[#151515]">
            <div className="w-6 h-6 border-2 border-neutral-900 dark:border-white border-t-transparent animate-spin mb-2" />
            <span className="font-mono text-xs text-neutral-500 dark:text-neutral-400 tabular-nums">
              Memuat Hal {pageNum}...
            </span>
          </div>
        )}

        {/* Realistic spine gutter shading */}
        <div
          aria-hidden="true"
          className="absolute inset-y-0 w-9 pointer-events-none"
          style={
            isLeft
              ? {
                  right: 0,
                  background:
                    'linear-gradient(to left, rgba(0,0,0,0.16) 0%, rgba(0,0,0,0.04) 48%, rgba(0,0,0,0) 100%)',
                }
              : {
                  left: 0,
                  background:
                    'linear-gradient(to right, rgba(0,0,0,0.16) 0%, rgba(0,0,0,0.04) 48%, rgba(0,0,0,0) 100%)',
                }
          }
        />

        {/* Optional 4 subtle cover staple dots along outer cover spine edge */}
        {Boolean(imposition.options.showCoverStapleDots) && (isCoverFace || isBackCoverFace) && (
          <div aria-hidden="true" className="absolute inset-0 pointer-events-none z-20">
            {COVER_STAPLE_DOT_POSITIONS.map((dot) => (
              <span
                key={dot.index}
                className={`absolute -translate-y-1/2 w-[4px] h-[4px] rounded-full bg-neutral-600/90 dark:bg-neutral-300/90 ring-1 ring-white/75 dark:ring-black/60 ${
                  isLeft ? 'right-0 translate-x-1/2' : 'left-0 -translate-x-1/2'
                }`}
                style={{ top: `${dot.yPercentFromTop}%` }}
              />
            ))}
          </div>
        )}
      </div>
    );
  };

  // Compute responsive base dimensions for 2D spread that maximize viewport presence
  const stageChromeOffsetPx = barsHidden ? 28 : 116;
  const spreadHeightCss = `calc((100vh - ${stageChromeOffsetPx}px) * ${zoomLevel / 100})`;
  const singlePageAspectRatio = 148.5 / 210;
  const doublePageAspectRatio = 297 / 210;

  return (
    <div
      ref={theaterRef}
      data-testid="booklet-preview-theater"
      className="fixed inset-0 z-50 flex flex-col bg-[#ECECE8] dark:bg-[#0B0B0B] text-neutral-950 dark:text-neutral-100 select-none overflow-hidden"
    >
      {/* Hidden File Input for opening PDFs directly inside Preview Mode */}
      {onOpenFiles && (
        <input
          ref={fileInputRef}
          type="file"
          accept=".pdf,application/pdf"
          multiple
          className="hidden"
          onChange={(e) => {
            if (e.target.files && e.target.files.length > 0) {
              onOpenFiles(Array.from(e.target.files));
              e.target.value = '';
            }
          }}
        />
      )}

      {/* THIN TOP CONTROL BAR (Collapsible with H) */}
      <header
        data-testid="theater-top-bar"
        aria-hidden={barsHidden}
        className={`fixed top-0 inset-x-0 z-30 h-11 px-3 sm:px-4 bg-white dark:bg-[#141414] border-b border-neutral-900 dark:border-neutral-700 flex items-center justify-between gap-3 transition-all duration-150 ${
          barsHidden ? '-translate-y-full opacity-0 pointer-events-none' : 'translate-y-0 opacity-100'
        }`}
      >
        {/* Left: Back to Print Mode + Document Name / Switcher */}
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={handleExitTheater}
            title="Kembali ke Mode Cetak & Ekspor (Esc)"
            className="h-7 px-2.5 border border-neutral-900 dark:border-neutral-600 bg-white dark:bg-[#1C1C1C] hover:bg-neutral-950 hover:text-white dark:hover:bg-neutral-100 dark:hover:text-neutral-950 text-neutral-950 dark:text-white text-xs font-semibold flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Mode Cetak</span>
          </button>

          <span className="text-neutral-300 dark:text-neutral-700 hidden sm:inline" aria-hidden="true">/</span>

          {readyBatchItems.length > 1 && onSelectItem ? (
            <select
              aria-label="Pilih dokumen PDF"
              value={activeItemId || ''}
              onChange={(e) => onSelectItem(e.target.value)}
              className="h-7 max-w-[200px] sm:max-w-[260px] px-2 bg-[#FAFAF8] dark:bg-[#1C1C1C] border border-neutral-300 dark:border-neutral-700 text-xs font-semibold text-neutral-950 dark:text-white truncate focus:outline-none focus:border-neutral-950 dark:focus:border-white cursor-pointer"
            >
              {readyBatchItems.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.filename}
                </option>
              ))}
            </select>
          ) : (
            <span
              className="text-xs font-semibold text-neutral-900 dark:text-neutral-100 truncate max-w-[150px] sm:max-w-[260px]"
              title={imposition.metadata.filename}
            >
              {imposition.metadata.filename}
            </span>
          )}

          {onOpenFiles && (
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              title="Buka berkas PDF lain"
              aria-label="Buka berkas PDF lain"
              className="h-7 px-2 border border-neutral-300 dark:border-neutral-700 bg-[#FAFAF8] dark:bg-[#1C1C1C] hover:border-neutral-900 dark:hover:border-neutral-400 text-neutral-700 dark:text-neutral-300 text-xs font-medium flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <FolderOpen className="w-3.5 h-3.5" />
              <span className="hidden md:inline">Buka PDF</span>
            </button>
          )}
        </div>

        {/* Center: View Style Switcher (Spread 2D vs Flipbook 3D) */}
        <div className="flex items-center border border-neutral-900 dark:border-neutral-600 text-xs font-semibold shrink-0">
          <button
            type="button"
            onClick={() => setDisplayMode('spread')}
            aria-pressed={displayMode === 'spread'}
            title="Tampilan Spread Baca 2D (Tombol 1)"
            className={`h-7 px-2.5 flex items-center gap-1.5 transition-colors whitespace-nowrap cursor-pointer ${
              displayMode === 'spread'
                ? 'bg-neutral-950 dark:bg-neutral-100 text-white dark:text-neutral-950'
                : 'bg-white dark:bg-[#1C1C1C] text-neutral-700 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800'
            }`}
          >
            <BookOpen className="w-3.5 h-3.5" />
            <span>Spread 2D</span>
          </button>
          <button
            type="button"
            onClick={() => setDisplayMode('flipbook')}
            aria-pressed={displayMode === 'flipbook'}
            title="Tampilan Flipbook 3D (Tombol 2)"
            className={`h-7 px-2.5 border-l border-neutral-900 dark:border-neutral-600 flex items-center gap-1.5 transition-colors whitespace-nowrap cursor-pointer ${
              displayMode === 'flipbook'
                ? 'bg-[#D9381E] dark:bg-[#F04A2E] text-white'
                : 'bg-white dark:bg-[#1C1C1C] text-neutral-700 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800'
            }`}
          >
            <Box className="w-3.5 h-3.5" />
            <span>Flipbook 3D</span>
          </button>
        </div>

        {/* Right: Zoom / Tilt + Utility Controls */}
        <div className="flex items-center gap-1.5 shrink-0">
          {displayMode === 'spread' ? (
            <div className="hidden sm:flex items-center border border-neutral-300 dark:border-neutral-700 bg-[#FAFAF8] dark:bg-[#1C1C1C]">
              <button
                type="button"
                onClick={handleZoomOut}
                disabled={zoomLevel <= MIN_ZOOM}
                aria-label="Perkecil bacaan"
                title="Perkecil (-)"
                className="h-7 w-7 flex items-center justify-center text-neutral-800 dark:text-neutral-200 hover:bg-neutral-200 dark:hover:bg-neutral-800 disabled:opacity-35 disabled:pointer-events-none cursor-pointer"
              >
                <ZoomOut className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={handleZoomReset}
                title="Reset zoom ke 100% (0)"
                data-testid="theater-zoom-readout"
                className="h-7 px-2 border-x border-neutral-300 dark:border-neutral-700 font-mono text-[11px] font-bold tabular-nums text-neutral-950 dark:text-white hover:bg-neutral-200 dark:hover:bg-neutral-800 min-w-[46px] text-center cursor-pointer"
              >
                {zoomLevel}%
              </button>
              <button
                type="button"
                onClick={handleZoomIn}
                disabled={zoomLevel >= MAX_ZOOM}
                aria-label="Perbesar bacaan"
                title="Perbesar (+)"
                className="h-7 w-7 flex items-center justify-center text-neutral-800 dark:text-neutral-200 hover:bg-neutral-200 dark:hover:bg-neutral-800 disabled:opacity-35 disabled:pointer-events-none cursor-pointer"
              >
                <ZoomIn className="w-3.5 h-3.5" />
              </button>
            </div>
          ) : (
            <div className="hidden sm:flex items-center gap-1.5 h-7 px-2 border border-neutral-300 dark:border-neutral-700 bg-[#FAFAF8] dark:bg-[#1C1C1C]">
              <SlidersHorizontal className="w-3 h-3 text-neutral-500" />
              <label htmlFor="theater-flip-tilt" className="text-[11px] text-neutral-600 dark:text-neutral-400">
                Sudut
              </label>
              <input
                id="theater-flip-tilt"
                type="range"
                min={0}
                max={28}
                step={2}
                value={flipTilt}
                onChange={(e) => setFlipTilt(Number(e.target.value))}
                className="w-14 accent-[#D9381E] cursor-pointer"
              />
              <span className="font-mono text-[10px] tabular-nums text-neutral-700 dark:text-neutral-300 w-6 text-right">
                {flipTilt}°
              </span>
            </div>
          )}

          <button
            type="button"
            onClick={toggleTheme}
            aria-label={theme === 'dark' ? 'Beralih ke Mode Terang' : 'Beralih ke Mode Gelap'}
            title={theme === 'dark' ? 'Mode Terang' : 'Mode Gelap'}
            className="h-7 w-7 border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#1C1C1C] hover:border-neutral-900 dark:hover:border-neutral-400 flex items-center justify-center text-neutral-800 dark:text-neutral-200 transition-colors cursor-pointer"
          >
            {theme === 'dark' ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
          </button>

          <button
            type="button"
            onClick={toggleNativeFullscreen}
            aria-label={isNativeFullscreen ? 'Keluar Layar Penuh' : 'Layar Penuh Sistem'}
            title={isNativeFullscreen ? 'Keluar Layar Penuh (F)' : 'Layar Penuh Sistem (F)'}
            className="h-7 w-7 border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#1C1C1C] hover:border-neutral-900 dark:hover:border-neutral-400 flex items-center justify-center text-neutral-800 dark:text-neutral-200 transition-colors cursor-pointer"
          >
            {isNativeFullscreen ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
          </button>

          <button
            type="button"
            onClick={() => setBarsHidden(true)}
            aria-label="Sembunyikan bilah kontrol"
            title="Sembunyikan bar kontrol (H)"
            className="h-7 w-7 border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#1C1C1C] hover:border-neutral-900 dark:hover:border-neutral-400 flex items-center justify-center text-neutral-800 dark:text-neutral-200 transition-colors cursor-pointer"
          >
            <EyeOff className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            onClick={() => setShowShortcutHelp((prev) => !prev)}
            aria-label="Panduan pintasan keyboard"
            title="Pintasan Keyboard (?)"
            className={`h-7 w-7 border flex items-center justify-center transition-colors cursor-pointer ${
              showShortcutHelp
                ? 'border-[#D9381E] bg-[#D9381E] text-white'
                : 'border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#1C1C1C] hover:border-neutral-900 dark:hover:border-neutral-400 text-neutral-800 dark:text-neutral-200'
            }`}
          >
            <Keyboard className="w-3.5 h-3.5" />
          </button>
        </div>
      </header>

      {/* FLOATING MICRO RESTORE BUTTON WHEN BARS ARE HIDDEN (H) */}
      {barsHidden && (
        <button
          type="button"
          onClick={() => setBarsHidden(false)}
          data-testid="restore-theater-bars"
          title="Tampilkan kembali bar kontrol (H)"
          className="fixed top-3 right-3 z-40 h-8 px-2.5 bg-white/90 dark:bg-[#161616]/90 border border-neutral-900 dark:border-neutral-600 text-neutral-900 dark:text-neutral-100 hover:bg-neutral-950 hover:text-white dark:hover:bg-neutral-100 dark:hover:text-neutral-950 text-[11px] font-mono font-semibold flex items-center gap-1.5 transition-colors cursor-pointer"
        >
          <Eye className="w-3.5 h-3.5" />
          <span>Bar (H)</span>
        </button>
      )}

      {/* MAIN FULL-VIEWPORT BOOKLET STAGE */}
      <main
        ref={stageScrollRef}
        onMouseDown={displayMode === 'spread' ? handlePanStart : undefined}
        onMouseMove={displayMode === 'spread' ? handlePanMove : undefined}
        onMouseUp={displayMode === 'spread' ? handlePanEnd : undefined}
        onMouseLeave={displayMode === 'spread' ? handlePanEnd : undefined}
        className={`relative flex-1 w-full overflow-auto prepress-grid flex items-center justify-center transition-[padding] duration-150 ${
          barsHidden ? 'pt-3 pb-3' : 'pt-14 pb-14'
        } ${
          displayMode === 'spread' && zoomLevel > 100
            ? isPanning
              ? 'cursor-grabbing'
              : 'cursor-grab'
            : ''
        }`}
      >
        {/* Subtle Edge Prev/Next Arrows (Desktop quick mouse navigation) */}
        {spreadIndex > 0 && (
          <button
            type="button"
            onClick={handlePrev}
            aria-label="Halaman sebelumnya"
            title="Sebelumnya (←)"
            className="hidden md:flex fixed left-3 top-1/2 -translate-y-1/2 z-20 h-11 w-9 items-center justify-center bg-white/85 dark:bg-[#161616]/85 border border-neutral-900 dark:border-neutral-600 text-neutral-950 dark:text-white hover:bg-neutral-950 hover:text-white dark:hover:bg-neutral-100 dark:hover:text-neutral-950 transition-colors cursor-pointer"
          >
            <ChevronLeft className="w-5 h-5" />
          </button>
        )}
        {spreadIndex < totalLeaves && (
          <button
            type="button"
            onClick={handleNext}
            aria-label="Halaman berikutnya"
            title="Berikutnya (→)"
            className="hidden md:flex fixed right-3 top-1/2 -translate-y-1/2 z-20 h-11 w-9 items-center justify-center bg-white/85 dark:bg-[#161616]/85 border border-neutral-900 dark:border-neutral-600 text-neutral-950 dark:text-white hover:bg-neutral-950 hover:text-white dark:hover:bg-neutral-100 dark:hover:text-neutral-950 transition-colors cursor-pointer"
          >
            <ChevronRight className="w-5 h-5" />
          </button>
        )}

        {displayMode === 'spread' ? (
          <div
            data-testid="theater-spread-stage"
            className="flex items-center justify-center m-auto px-4 sm:px-14"
          >
            {isFrontCover ? (
              /* Front Cover (Single centered A5 page) */
              <div
                data-testid="theater-front-cover"
                className="relative border-2 border-neutral-900 dark:border-neutral-600 bg-white dark:bg-[#191919] shadow-[0_14px_38px_rgba(0,0,0,0.16)] dark:shadow-[0_18px_46px_rgba(0,0,0,0.55)] shrink-0"
                style={{
                  height: spreadHeightCss,
                  width: `calc(${spreadHeightCss} * ${singlePageAspectRatio})`,
                  maxWidth: zoomLevel <= 100 ? '92vw' : undefined,
                }}
              >
                {renderSpreadPage(rightPageNum, 'right', true, false)}
              </div>
            ) : isBackCover ? (
              /* Back Cover (Single centered A5 page) */
              <div
                data-testid="theater-back-cover"
                className="relative border-2 border-neutral-900 dark:border-neutral-600 bg-white dark:bg-[#191919] shadow-[0_14px_38px_rgba(0,0,0,0.16)] dark:shadow-[0_18px_46px_rgba(0,0,0,0.55)] shrink-0"
                style={{
                  height: spreadHeightCss,
                  width: `calc(${spreadHeightCss} * ${singlePageAspectRatio})`,
                  maxWidth: zoomLevel <= 100 ? '92vw' : undefined,
                }}
              >
                {renderSpreadPage(leftPageNum, 'left', false, true)}
              </div>
            ) : (
              /* Open 2-Page Booklet Spread */
              <div
                data-testid="theater-open-spread"
                className="relative flex items-stretch border-2 border-neutral-900 dark:border-neutral-600 bg-white dark:bg-[#191919] shadow-[0_16px_44px_rgba(0,0,0,0.18)] dark:shadow-[0_20px_52px_rgba(0,0,0,0.6)] shrink-0"
                style={{
                  height: spreadHeightCss,
                  width: `calc(${spreadHeightCss} * ${doublePageAspectRatio})`,
                  maxWidth: zoomLevel <= 100 ? '92vw' : undefined,
                }}
              >
                <div className="w-1/2 h-full border-r border-neutral-300 dark:border-neutral-700">
                  {renderSpreadPage(leftPageNum, 'left', false, false)}
                </div>

                {/* Subtle center spine crease line */}
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute top-0 bottom-0 left-1/2 -translate-x-1/2 w-[2px] bg-neutral-900/15 dark:bg-black/45 z-20"
                />

                <div className="w-1/2 h-full">
                  {renderSpreadPage(rightPageNum, 'right', false, false)}
                </div>
              </div>
            )}
          </div>
        ) : (
          <div data-testid="theater-flipbook-stage" className="w-full h-full flex items-center justify-center">
            <Flipbook3DViewer
              imposition={imposition}
              pdfDocument={pdfDocument}
              controlledFlippedCount={spreadIndex}
              onFlippedCountChange={setSpreadIndex}
              immersive
              tiltAngle={flipTilt}
            />
          </div>
        )}
      </main>

      {/* THIN BOTTOM NAVIGATION BAR (Collapsible with H) */}
      <footer
        data-testid="theater-bottom-bar"
        aria-hidden={barsHidden}
        className={`fixed bottom-0 inset-x-0 z-30 h-11 px-3 sm:px-4 bg-white dark:bg-[#141414] border-t border-neutral-900 dark:border-neutral-700 flex items-center justify-between gap-3 transition-all duration-150 ${
          barsHidden ? 'translate-y-full opacity-0 pointer-events-none' : 'translate-y-0 opacity-100'
        }`}
      >
        {/* Left: Cover + Previous */}
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={handleFirst}
            disabled={spreadIndex === 0}
            title="Lompat ke Sampul Depan (Home)"
            className="hidden sm:inline-flex h-7 px-2 border border-neutral-300 dark:border-neutral-700 bg-[#FAFAF8] dark:bg-[#1C1C1C] hover:border-neutral-900 dark:hover:border-neutral-400 text-[11px] font-semibold text-neutral-800 dark:text-neutral-200 items-center disabled:opacity-35 disabled:pointer-events-none cursor-pointer"
          >
            Sampul
          </button>
          <button
            type="button"
            onClick={handlePrev}
            disabled={spreadIndex === 0}
            className="h-7 px-2.5 border border-neutral-900 dark:border-neutral-600 bg-white dark:bg-[#1C1C1C] hover:bg-neutral-950 hover:text-white dark:hover:bg-neutral-100 dark:hover:text-neutral-950 text-xs font-semibold text-neutral-950 dark:text-white disabled:opacity-35 disabled:pointer-events-none flex items-center gap-1 transition-colors cursor-pointer"
          >
            <ChevronLeft className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Sebelumnya</span>
          </button>
        </div>

        {/* Center: Spread Scrubber + Mono Position Readout */}
        <div className="flex items-center gap-3 flex-1 max-w-xl min-w-0 justify-center">
          <span
            data-testid="theater-spread-status"
            className="font-mono text-xs font-bold tabular-nums text-neutral-950 dark:text-white whitespace-nowrap shrink-0"
          >
            {spreadStatusText}
          </span>
          <input
            type="range"
            aria-label="Navigasi posisi halaman booklet"
            min={0}
            max={totalLeaves}
            step={1}
            value={spreadIndex}
            onChange={(e) => setSpreadIndex(Number(e.target.value))}
            className="w-full max-w-[260px] accent-[#D9381E] cursor-pointer"
          />
          <span
            data-testid="theater-spread-counter"
            className="font-mono text-[11px] tabular-nums text-neutral-500 dark:text-neutral-400 whitespace-nowrap shrink-0"
          >
            {spreadIndex} / {totalLeaves}
          </span>
        </div>

        {/* Right: Next + Back Cover */}
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={handleNext}
            disabled={spreadIndex >= totalLeaves}
            className="h-7 px-2.5 border border-neutral-900 dark:border-neutral-600 bg-white dark:bg-[#1C1C1C] hover:bg-neutral-950 hover:text-white dark:hover:bg-neutral-100 dark:hover:text-neutral-950 text-xs font-semibold text-neutral-950 dark:text-white disabled:opacity-35 disabled:pointer-events-none flex items-center gap-1 transition-colors cursor-pointer"
          >
            <span className="hidden sm:inline">Berikutnya</span>
            <ChevronRight className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={handleLast}
            disabled={spreadIndex >= totalLeaves}
            title="Lompat ke Sampul Belakang (End)"
            className="hidden sm:inline-flex h-7 px-2 border border-neutral-300 dark:border-neutral-700 bg-[#FAFAF8] dark:bg-[#1C1C1C] hover:border-neutral-900 dark:hover:border-neutral-400 text-[11px] font-semibold text-neutral-800 dark:text-neutral-200 items-center disabled:opacity-35 disabled:pointer-events-none cursor-pointer"
          >
            Belakang
          </button>
        </div>
      </footer>

      {/* KEYBOARD SHORTCUT HELP OVERLAY (?) */}
      {showShortcutHelp && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Panduan Pintasan Keyboard"
          data-testid="theater-shortcut-modal"
          onClick={() => setShowShortcutHelp(false)}
          className="fixed inset-0 z-50 bg-black/55 flex items-center justify-center p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md bg-white dark:bg-[#161616] border-2 border-neutral-900 dark:border-neutral-600"
          >
            <div className="px-4 py-3 border-b border-neutral-900 dark:border-neutral-700 flex items-center justify-between bg-[#FAFAF8] dark:bg-[#121212]">
              <div className="flex items-center gap-2">
                <Keyboard className="w-4 h-4 text-[#D9381E] dark:text-[#F04A2E]" />
                <h2 className="font-display text-sm font-bold text-neutral-950 dark:text-white">
                  Pintasan Keyboard Mode Pratinjau
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setShowShortcutHelp(false)}
                aria-label="Tutup panduan pintasan"
                className="h-7 w-7 border border-neutral-300 dark:border-neutral-700 hover:border-neutral-900 dark:hover:border-neutral-400 flex items-center justify-center text-neutral-700 dark:text-neutral-300 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>

            <div className="divide-y divide-neutral-200 dark:divide-neutral-800">
              {SHORTCUTS.map((item) => (
                <div key={item.keys} className="px-4 py-2.5 flex items-center justify-between gap-4 text-xs">
                  <span className="text-neutral-700 dark:text-neutral-300">{item.desc}</span>
                  <kbd className="font-mono text-[11px] font-semibold px-1.5 py-0.5 border border-neutral-400 dark:border-neutral-600 bg-[#FAFAF8] dark:bg-[#1F1F1F] text-neutral-950 dark:text-white whitespace-nowrap shrink-0">
                    {item.keys}
                  </kbd>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
