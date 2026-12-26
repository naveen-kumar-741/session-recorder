const UNSUPPORTED_MESSAGE = 'This recording could not be converted to MP4 in this browser. Export it as WebM instead.';

/** Converts a WebM recording to MP4 (H.264 video, AAC sound) with the browser's own encoders. */
export async function convertWebmToMp4(webm: Blob, onProgress?: (fraction: number) => void): Promise<Blob> {
  // Loaded on demand, because most visits to the dashboard do not need it.
  const {
    BlobSource,
    BufferTarget,
    Conversion,
    Input,
    Mp4OutputFormat,
    Output,
    QUALITY_HIGH,
    WEBM,
    getFirstEncodableAudioCodec,
  } = await import('mediabunny');

  const input = new Input({ source: new BlobSource(webm), formats: [WEBM] });
  const videoTrack = await input.getPrimaryVideoTrack();
  if (!videoTrack) throw new Error('This recording has no video.');

  // H.264 needs even sides, but a recorded tab can have any size.
  const toEven = (value: number) => Math.max(2, Math.floor(value / 2) * 2);
  const target = new BufferTarget();
  const conversion = await Conversion.init({
    input,
    output: new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target }),
    video: {
      codec: 'avc',
      quality: QUALITY_HIGH,
      width: toEven(await videoTrack.getDisplayWidth()),
      height: toEven(await videoTrack.getDisplayHeight()),
      // The page can change size during a recording.
      fit: 'contain',
    },
    // AAC plays everywhere, but Chrome cannot encode it on every system.
    audio: { codec: (await getFirstEncodableAudioCodec(['aac', 'opus'])) ?? undefined },
  });
  // Without this check, a track that cannot be converted would just be missing.
  if (!conversion.isValid || conversion.discardedTracks.length > 0) throw new Error(UNSUPPORTED_MESSAGE);

  conversion.onProgress = (fraction) => onProgress?.(fraction);
  await conversion.execute();
  if (!target.buffer) throw new Error(UNSUPPORTED_MESSAGE);
  return new Blob([target.buffer], { type: 'video/mp4' });
}
