import { describe, expect, it } from 'vitest';
import {
  buildCliScript,
  parseTrackLogLine,
  playerCommandFor,
} from '../server/stationCli.ts';

describe('station CLI script', () => {
  it('sends the menu key q first and the text as a separate line', () => {
    const script = buildCliScript('пауза', 3);
    expect(script).toContain(`printf 'q\\n' >&3`);
    expect(script).toContain(`printf '%s\\n' 'пауза' >&3`);
    expect(script).toContain('sleep 3');
    expect(script).toContain(`printf 'x\\n' >&3`);
    expect(script).not.toContain(`'q пауза'`);
    expect(script).not.toContain('q q ');
  });

  it('quotes single quotes inside the command text', () => {
    const script = buildCliScript(`it's`, 1);
    expect(script).toContain(`printf '%s\\n' 'it'\\''s'`);
  });

  it('feeds the console through a FIFO and cleans it up', () => {
    const script = buildCliScript('продолжи', 2);
    expect(script).toContain('mkfifo "$FIFO"');
    expect(script).toContain(`< "$FIFO" > "$OUT"`);
    expect(script).toContain('rm -f "$FIFO" "$OUT"');
  });
});

describe('player command mapping', () => {
  it('sends пауза when playing and продолжи when paused', () => {
    expect(playerCommandFor('play_pause', false)).toMatchObject({ text: 'пауза', paused: true });
    expect(playerCommandFor('play_pause', true)).toMatchObject({ text: 'продолжи', paused: false });
  });

  it('pauses explicitly and resumes the state after a track switch', () => {
    expect(playerCommandFor('pause', false)).toMatchObject({ text: 'пауза', paused: true });
    expect(playerCommandFor('next', true)).toMatchObject({ text: 'следующий трек', paused: false });
    expect(playerCommandFor('prev', true)).toMatchObject({ text: 'предыдущий трек', paused: false });
  });
});

describe('track_start log parsing', () => {
  const line =
    '2026-12-14 21:15:06.123 [maind] event=track_start, payload={"id":"12345","url":"https://music.example/stream?x=1","bitrate":192,"codec":"aac","quality":"high"}';

  it('extracts track fields and the log timestamp', () => {
    const track = parseTrackLogLine(line);
    expect(track).not.toBeNull();
    expect(track).toMatchObject({
      trackId: '12345',
      url: 'https://music.example/stream?x=1',
      bitrate: 192,
      codec: 'aac',
      quality: 'high',
    });
    expect(track?.startedAt).toBe(new Date(2026, 11, 14, 21, 15, 6).getTime());
  });

  it('handles nested payloads and trailing log fields', () => {
    const nested =
      'event=track_start, payload={"id":42,"url":"https://a.example/x","bitrate":"128","codec":"mp3","quality":"norm","meta":{"album":"{x}"}} extra=1';
    expect(parseTrackLogLine(nested)).toMatchObject({
      trackId: '42',
      bitrate: 128,
      codec: 'mp3',
    });
  });

  it('ignores unrelated and malformed lines', () => {
    expect(parseTrackLogLine('event=something_else, payload={"id":"1"}')).toBeNull();
    expect(parseTrackLogLine('event=track_start, payload={broken')).toBeNull();
    expect(parseTrackLogLine('event=track_start, payload=null')).toBeNull();
  });
});
