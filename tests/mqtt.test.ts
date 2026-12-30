import { describe, expect, it } from 'vitest';
import {
  MqttStreamParser,
  encodeConnect,
  encodePingreq,
  encodePublish,
  encodeSubscribe,
  parseConnack,
  parsePublish,
  parseSuback,
  parseSubscribe,
} from '../server/mqtt.ts';

describe('mqtt codec', () => {
  it('round-trips CONNECT, SUBSCRIBE and PUBLISH', () => {
    const parser = new MqttStreamParser();
    const parser2 = new MqttStreamParser();
    const packets = parser.push(
      Buffer.concat([
        encodeConnect('acc-client-1', 60),
        encodeSubscribe(7, 'alice-control-center/v2/presence/+'),
        encodePublish('alice-control-center/v2/presence/abc', '{"v":1}', true),
        encodePingreq(),
      ]),
    );
    expect(packets.map((packet) => packet.type)).toEqual([1, 8, 3, 12]);
    expect(packets[0].body.subarray(0, 6)).toEqual(Buffer.from('\u0000\u0004MQTT', 'utf8'));
    const subscribe = parseSubscribe(packets[1]);
    expect(subscribe).toEqual({
      packetId: 7,
      topics: [{ filter: 'alice-control-center/v2/presence/+', qos: 0 }],
    });
    const publish = parsePublish(packets[2]);
    expect(publish.topic).toBe('alice-control-center/v2/presence/abc');
    expect(publish.payload.toString('utf8')).toBe('{"v":1}');
    expect(publish.retain).toBe(true);
    expect(publish.qos).toBe(0);

    // Fragmented delivery (and a split remaining length) parses exactly the same packets.
    const raw = encodePublish('a/b', 'x'.repeat(200));
    const fragmented: number[] = [];
    for (let index = 0; index < raw.length; index += 1) {
      const out = parser2.push(raw.subarray(index, index + 1));
      fragmented.push(...out.map((packet) => packet.type));
      if (out.length) expect(parsePublish(out[0]).payload.length).toBe(200);
    }
    expect(fragmented).toEqual([3]);
  });

  it('parses CONNACK and SUBACK', () => {
    const connack = new MqttStreamParser().push(Buffer.from([0x20, 0x02, 0x00, 0x00]))[0];
    expect(parseConnack(connack)).toEqual({ accepted: true, returnCode: 0 });
    expect(parseConnack({ type: 2, flags: 0, body: Buffer.from([0, 5]) })).toEqual({
      accepted: false,
      returnCode: 5,
    });
    const suback = new MqttStreamParser().push(Buffer.from([0x90, 0x03, 0x00, 0x07, 0x80]))[0];
    expect(parseSuback(suback)).toEqual({ packetId: 7, granted: [0x80] });
  });

  it('rejects malformed remaining lengths and truncated PUBLISH', () => {
    expect(() => new MqttStreamParser().push(Buffer.from([0x30, 0x80, 0x80, 0x80, 0x80, 0x01]))).toThrow();
    expect(() => parsePublish({ type: 3, flags: 0, body: Buffer.from([0x00, 0x05, 0x61]) })).toThrow();
  });
});
