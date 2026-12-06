'use client';

export interface CompressedImageResult {
  dataUrl: string;
  size: number;
  width?: number;
  height?: number;
}

const DEFAULT_MAX_DIMENSION = 1280;
const DEFAULT_QUALITY = 0.84;
const DEFAULT_MAX_RAW_BYTES = 15 * 1024 * 1024; // 15 MB hard ceiling

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('无法读取图片内容'));
      }
    };
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('图片格式不支持或已损坏'));
    img.src = src;
  });
}

function estimateDataUrlBytes(dataUrl: string): number {
  const comma = dataUrl.indexOf(',');
  const base64Len = comma >= 0 ? dataUrl.length - comma - 1 : dataUrl.length;
  return Math.floor((base64Len * 3) / 4);
}

/**
 * Compresses and downscales uploaded/pasted reference images client-side before sending to
 * API routes or persisting in project messages, preventing 413 payload failures and store bloat.
 * Keeps crisp small images untouched if re-encoding would make them larger.
 */
export async function compressImageFileToDataUrl(
  file: File,
  options?: {
    maxDimension?: number;
    quality?: number;
    maxRawBytes?: number;
  }
): Promise<CompressedImageResult> {
  if (!file.type.startsWith('image/')) {
    throw new Error('仅支持上传图片格式（PNG / JPG / WebP）');
  }
  const maxRawBytes = options?.maxRawBytes ?? DEFAULT_MAX_RAW_BYTES;
  if (file.size > maxRawBytes) {
    throw new Error(`单张图片不能超过 ${Math.round(maxRawBytes / (1024 * 1024))}MB`);
  }

  const rawDataUrl = await readFileAsDataUrl(file);
  // Skip SVG / GIF animation re-encoding; keep lightweight vector/animated uploads intact
  if (file.type === 'image/svg+xml' || file.type === 'image/gif') {
    return { dataUrl: rawDataUrl, size: estimateDataUrlBytes(rawDataUrl) };
  }

  if (typeof document === 'undefined') {
    return { dataUrl: rawDataUrl, size: estimateDataUrlBytes(rawDataUrl) };
  }

  try {
    const img = await loadImageElement(rawDataUrl);
    const maxDim = options?.maxDimension ?? DEFAULT_MAX_DIMENSION;
    const quality = options?.quality ?? DEFAULT_QUALITY;
    const origW = img.naturalWidth || img.width;
    const origH = img.naturalHeight || img.height;
    if (!origW || !origH) {
      return { dataUrl: rawDataUrl, size: estimateDataUrlBytes(rawDataUrl) };
    }

    const scale = Math.min(1, maxDim / Math.max(origW, origH));
    const targetW = Math.max(1, Math.round(origW * scale));
    const targetH = Math.max(1, Math.round(origH * scale));

    // If image is already compact (< 240 KB) and within bounds, keep original lossless bytes
    if (scale === 1 && file.size <= 240 * 1024) {
      return {
        dataUrl: rawDataUrl,
        size: estimateDataUrlBytes(rawDataUrl),
        width: origW,
        height: origH,
      };
    }

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return { dataUrl: rawDataUrl, size: estimateDataUrlBytes(rawDataUrl), width: origW, height: origH };
    }

    // Paint clean white backing before JPEG export so transparent PNG UI screenshots never turn black
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, targetW, targetH);
    ctx.drawImage(img, 0, 0, targetW, targetH);

    const jpegUrl = canvas.toDataURL('image/jpeg', quality);
    const rawBytes = estimateDataUrlBytes(rawDataUrl);
    const jpegBytes = estimateDataUrlBytes(jpegUrl);

    // Choose whichever is smaller (or always use downscaled canvas when scale < 1)
    if (scale < 1 || jpegBytes < rawBytes) {
      return {
        dataUrl: jpegUrl,
        size: jpegBytes,
        width: targetW,
        height: targetH,
      };
    }
    return {
      dataUrl: rawDataUrl,
      size: rawBytes,
      width: origW,
      height: origH,
    };
  } catch {
    return { dataUrl: rawDataUrl, size: estimateDataUrlBytes(rawDataUrl) };
  }
}
