/* What a browser may play, and the part of a file its player asks for. */

const TYPES = {
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg', mov: 'video/quicktime', mkv: 'video/x-matroska',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac', wav: 'audio/wav',
};

/** The type of a file a browser may play, by its name; '' for any other file. */
export function mediaType(name) {
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase();
  return Object.hasOwn(TYPES, ext) ? TYPES[ext] : '';
}

/**
 * The bytes a Range header asks for, `end` included, of a file of `size` bytes. All of them without
 * a header, or with one that is not a single range of bytes (which HTTP says to ignore); null when
 * the range starts after the end of the file.
 */
export function byteRange(header, size) {
  const whole = { start: 0, end: size - 1, partial: false };
  const [, from, to] = /^bytes=(\d*)-(\d*)$/.exec((header || '').trim()) || [];
  if (!from && !to) return whole;
  const start = from ? Number(from) : Math.max(0, size - Number(to));
  const end = from && to ? Math.min(Number(to), size - 1) : size - 1;
  if (from && to && Number(to) < start) return whole;
  return start > end ? null : { start, end, partial: true };
}
