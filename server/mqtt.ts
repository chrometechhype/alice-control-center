/**
 * Минимальный MQTT 3.1.1 поверх WebSocket: ровно те пакеты, которые нужны presence-клиенту
 * (CONNECT, SUBSCRIBE, PUBLISH QoS 0, PINGREQ, DISCONNECT) и разбор входящего потока.
 * QoS 1/2 не поддерживаются: presence-сообщения живут 75 секунд и перепубликуются каждые 20.
 */
export interface MqttPacket {
  type: number;
  flags: number;
  body: Buffer;
}

export interface MqttPublish {
  topic: string;
  payload: Buffer;
  retain: boolean;
  qos: number;
  packetId?: number;
}

const MAX_PACKET_BYTES = 256 * 1024;

function encodeRemainingLength(length: number): Buffer {
  if (!Number.isInteger(length) || length < 0 || length > 268_435_455) {
    throw new RangeError('MQTT remaining length out of range');
  }
  const bytes: number[] = [];
  let value = length;
  do {
    let byte = value % 128;
    value = Math.floor(value / 128);
    if (value > 0) byte |= 0x80;
    bytes.push(byte);
  } while (value > 0);
  return Buffer.from(bytes);
}

function encodeString(value: string): Buffer {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length > 0xffff) throw new RangeError('MQTT string too long');
  const length = Buffer.allocUnsafe(2);
  length.writeUInt16BE(bytes.length, 0);
  return Buffer.concat([length, bytes]);
}

function packet(firstByte: number, body: Buffer): Buffer {
  return Buffer.concat([Buffer.from([firstByte]), encodeRemainingLength(body.length), body]);
}

export function encodeConnect(clientId: string, keepaliveSec: number): Buffer {
  if (keepaliveSec < 0 || keepaliveSec > 0xffff) throw new RangeError('MQTT keepalive out of range');
  const keepalive = Buffer.allocUnsafe(2);
  keepalive.writeUInt16BE(keepaliveSec, 0);
  // Protocol name, level 4, clean session flag, keepalive, client id.
  const body = Buffer.concat([
    encodeString('MQTT'),
    Buffer.from([0x04, 0x02]),
    keepalive,
    encodeString(clientId),
  ]);
  return packet(0x10, body);
}

export function encodeSubscribe(packetId: number, topicFilter: string): Buffer {
  if (packetId < 1 || packetId > 0xffff) throw new RangeError('MQTT packet id out of range');
  const id = Buffer.allocUnsafe(2);
  id.writeUInt16BE(packetId, 0);
  const body = Buffer.concat([id, encodeString(topicFilter), Buffer.from([0x00])]);
  return packet(0x82, body);
}

export function encodePublish(topic: string, payload: Buffer | string, retain = false): Buffer {
  const data = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
  const body = Buffer.concat([encodeString(topic), data]);
  return packet(0x30 | (retain ? 0x01 : 0x00), body);
}

export function encodePingreq(): Buffer {
  return Buffer.from([0xc0, 0x00]);
}

export function encodeDisconnect(): Buffer {
  return Buffer.from([0xe0, 0x00]);
}

export class MqttStreamParser {
  private pending = Buffer.alloc(0);

  push(chunk: Buffer): MqttPacket[] {
    if (!chunk.length) return [];
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : Buffer.from(chunk);
    const packets: MqttPacket[] = [];

    for (;;) {
      const next = this.readOne();
      if (!next) break;
      packets.push(next.packet);
      this.pending = this.pending.subarray(next.consumed);
    }
    return packets;
  }

  private readOne(): { packet: MqttPacket; consumed: number } | null {
    if (this.pending.length < 2) return null;
    let value = 0;
    let multiplier = 1;
    let cursor = 1;
    let lengthBytes = 0;

    for (;;) {
      if (cursor >= this.pending.length) return null;
      if (lengthBytes >= 4) throw new Error('MQTT remaining length is too long');
      const byte = this.pending[cursor++];
      lengthBytes += 1;
      value += (byte & 0x7f) * multiplier;
      if ((byte & 0x80) === 0) break;
      if (lengthBytes === 4) throw new Error('MQTT remaining length is too long');
      multiplier *= 128;
    }

    if (value > MAX_PACKET_BYTES) throw new Error('MQTT packet too large');
    const total = cursor + value;
    if (this.pending.length < total) return null;

    return {
      packet: {
        type: this.pending[0] >> 4,
        flags: this.pending[0] & 0x0f,
        body: this.pending.subarray(cursor, total),
      },
      consumed: total,
    };
  }
}

export function parseConnack(packet: MqttPacket): { accepted: boolean; returnCode: number } {
  if (packet.type !== 2 || packet.body.length < 2) throw new Error('Bad CONNACK');
  return { accepted: packet.body[1] === 0, returnCode: packet.body[1] };
}

export function parseSuback(packet: MqttPacket): { packetId: number; granted: number[] } {
  if (packet.type !== 9 || packet.body.length < 3) throw new Error('Bad SUBACK');
  return {
    packetId: packet.body.readUInt16BE(0),
    granted: [...packet.body.subarray(2)],
  };
}

export function parsePublish(packet: MqttPacket): MqttPublish {
  if (packet.type !== 3) throw new Error('Not a PUBLISH');
  const qos = (packet.flags >> 1) & 0x03;
  if (qos === 3) throw new Error('Invalid PUBLISH QoS');
  if (packet.body.length < 2) throw new Error('Truncated PUBLISH');
  const topicLength = packet.body.readUInt16BE(0);
  const topicEnd = 2 + topicLength;
  if (topicLength < 1 || packet.body.length < topicEnd) throw new Error('Truncated PUBLISH topic');
  const topic = packet.body.subarray(2, topicEnd).toString('utf8');
  let offset = topicEnd;
  let packetId: number | undefined;
  if (qos > 0) {
    if (packet.body.length < offset + 2) throw new Error('Truncated PUBLISH packet id');
    packetId = packet.body.readUInt16BE(offset);
    offset += 2;
  }
  return {
    topic,
    payload: packet.body.subarray(offset),
    retain: (packet.flags & 0x01) === 1,
    qos,
    packetId,
  };
}

/** Подписка с QoS 0: брокер не пришлёт пакеты, требующие PUBACK. */
export function parseSubscribe(packet: MqttPacket): { packetId: number; topics: Array<{ filter: string; qos: number }> } {
  if (packet.type !== 8 || packet.body.length < 5) throw new Error('Bad SUBSCRIBE');
  const packetId = packet.body.readUInt16BE(0);
  let offset = 2;
  const topics: Array<{ filter: string; qos: number }> = [];
  while (offset < packet.body.length) {
    if (offset + 2 > packet.body.length) throw new Error('Truncated SUBSCRIBE topic');
    const length = packet.body.readUInt16BE(offset);
    offset += 2;
    if (length < 1 || offset + length + 1 > packet.body.length) throw new Error('Truncated SUBSCRIBE topic');
    const filter = packet.body.subarray(offset, offset + length).toString('utf8');
    offset += length;
    const qos = packet.body[offset++];
    topics.push({ filter, qos });
  }
  return { packetId, topics };
}
