import { createHmac } from 'node:crypto';

export function mobileInput(...fields: string[]): Buffer {
  return Buffer.concat(fields.flatMap(field => {
    const data = Buffer.from(field, 'utf8');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    return [length, data];
  }));
}

export function mobileHmac(key: Buffer, ...fields: string[]): Buffer {
  return createHmac('sha256', key).update(mobileInput(...fields)).digest();
}
