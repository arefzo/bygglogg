// Image preparation for uploads: downscale/compress large raster
// photos in the browser so typical phone photos fit the server's
// 5 MB limit and don't bloat the JSON state. Falls back to the
// original file whenever compression fails or would grow the file.

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_DIMENSION = 1920;
const JPEG_QUALITY = 0.85;
const SERVER_IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

export function readAsDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error ?? new Error('Kunde inte läsa filen.'));
    reader.readAsDataURL(blob);
  });
}

async function decodeImage(file) {
  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(file);
    } catch { /* fall through to <img> decoding */ }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error('Kunde inte läsa bilden.'));
      img.src = url;
    });
    return img;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

function renamed(name, ext) {
  const base = String(name ?? 'bild').replace(/\.[a-z0-9]+$/i, '');
  return `${base || 'bild'}.${ext}`;
}

/**
 * Prepare an image file for upload.
 * Returns { dataUrl, name, type, size } ready for the API.
 * Throws an Error with a Swedish, user-facing message on failure.
 */
export async function prepareImageUpload(file, { maxBytes = MAX_IMAGE_BYTES } = {}) {
  const original = async () => ({
    dataUrl: await readAsDataUrl(file),
    name: file.name,
    type: file.type,
    size: file.size,
  });

  // SVG is excluded server-side (scriptable); never try to convert it.
  if (file.type === 'image/svg+xml') {
    throw new Error('SVG-bilder stöds inte. Välj en JPG- eller PNG-bild.');
  }
  // GIF may be animated; canvas would flatten it. Keep as-is if it fits.
  if (file.type === 'image/gif') {
    if (file.size > maxBytes) throw new Error('Bilden är för stor (max 5 MB).');
    return original();
  }

  let bitmap;
  try {
    bitmap = await decodeImage(file);
  } catch {
    if (SERVER_IMAGE_MIMES.includes(file.type) && file.size <= maxBytes) return original();
    throw new Error('Bilden kunde inte läsas eller har ett format som inte stöds.');
  }

  try {
    const width = bitmap.width;
    const height = bitmap.height;
    const scale = Math.min(1, MAX_DIMENSION / Math.max(width, height));
    const needsResize = scale < 1;

    // Already small enough: keep the original bytes (preserves PNG
    // transparency and avoids re-encode quality loss).
    if (!needsResize && file.size <= maxBytes && SERVER_IMAGE_MIMES.includes(file.type)) {
      return original();
    }

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Bilden kunde inte bearbetas.');

    // PNG: try PNG first so transparency survives; only fall back to
    // JPEG (on white) if the PNG result is still too large.
    if (file.type === 'image/png') {
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const png = await canvasToBlob(canvas, 'image/png');
      if (png && png.size <= maxBytes && (needsResize || png.size < file.size)) {
        return {
          dataUrl: await readAsDataUrl(png),
          name: renamed(file.name, 'png'),
          type: 'image/png',
          size: png.size,
        };
      }
      ctx.globalCompositeOperation = 'destination-over';
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.globalCompositeOperation = 'source-over';
    } else {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    }

    const jpeg = await canvasToBlob(canvas, 'image/jpeg', JPEG_QUALITY);
    if (!jpeg) throw new Error('Bilden kunde inte bearbetas.');
    if (jpeg.size > maxBytes) throw new Error('Bilden är för stor (max 5 MB), även efter komprimering.');
    // Compression grew the file and the original was acceptable: keep it.
    if (!needsResize && jpeg.size >= file.size
      && file.size <= maxBytes && SERVER_IMAGE_MIMES.includes(file.type)) {
      return original();
    }
    return {
      dataUrl: await readAsDataUrl(jpeg),
      name: renamed(file.name, 'jpg'),
      type: 'image/jpeg',
      size: jpeg.size,
    };
  } finally {
    bitmap.close?.();
  }
}
