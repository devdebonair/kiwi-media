// Repackaged playback is a stream that starts at some offset into the movie, so the browser's own clock
// restarts at zero. This wraps a <video> so everything that reads or sets its time (progress tracking,
// moments, the guide) sees real positions in the whole movie.
export function createTimelineMedia(element, timeline) {
  return new Proxy(element, {
    get(target, property) {
      if (property === "currentTime") return timeline.position();
      if (property === "duration") return timeline.duration() ?? target.duration;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
    set(target, property, value) {
      if (property === "currentTime") { timeline.seek(Number(value)); return true; }
      return Reflect.set(target, property, value, target);
    },
  });
}

// Where a seek should land: inside what the browser can jump to it is a plain currentTime change; otherwise the
// stream is restarted at the new offset.
export function planSeek({ target, offset, localEnd }) {
  if (target >= offset && target <= offset + localEnd + 0.25) return { type: "local", time: Math.max(0, target - offset) };
  return { type: "restart", offset: Math.max(0, target) };
}

// How far into the current stream a plain currentTime change can go: data already received that the browser also
// reports as seekable. Chrome receives a piped stream but cannot seek in it (seekable stays 0-0), and setting
// currentTime there sends playback back to the stream's start.
export function localEndOf(media) {
  const { buffered, seekable } = media;
  let received = media.currentTime, reachable = 0;
  for (let index = 0; index < buffered.length; index++) if (buffered.start(index) <= media.currentTime + 0.25 && buffered.end(index) >= media.currentTime) { received = buffered.end(index); break; }
  for (let index = 0; index < seekable.length; index++) reachable = Math.max(reachable, seekable.end(index));
  return Math.min(received, reachable);
}
