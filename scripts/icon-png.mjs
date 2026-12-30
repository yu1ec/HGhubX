import zlib from "node:zlib";

export function readOpaqueIcon(data) {
  if (!data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new Error("not a PNG");
  let offset = 8;
  const chunks = [];
  while (offset < data.length) {
    const length = data.readUInt32BE(offset);
    const kind = data.toString("ascii", offset + 4, offset + 8);
    const body = data.subarray(offset + 8, offset + 8 + length);
    chunks.push([kind, body]);
    offset += length + 12;
  }
  const ihdr = chunks.find(([kind]) => kind === "IHDR")?.[1];
  if (!ihdr) throw new Error("missing IHDR");
  const width = ihdr.readUInt32BE(0), height = ihdr.readUInt32BE(4);
  const depth = ihdr[8], colorType = ihdr[9], interlace = ihdr[12];
  if (depth !== 8 || ![2, 6].includes(colorType) || interlace !== 0) throw new Error("unsupported PNG encoding");
  const channels = colorType === 6 ? 4 : 3, stride = width * channels;
  const raw = zlib.inflateSync(Buffer.concat(chunks.filter(([kind]) => kind === "IDAT").map(([, body]) => body)));
  if (raw.length !== (stride + 1) * height) throw new Error("invalid PNG scanline length");
  const rows = [];
  let previous = Buffer.alloc(stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const row = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let x = 0; x < stride; x += 1) {
      const left = x >= channels ? row[x - channels] : 0;
      const above = previous[x];
      const corner = x >= channels ? previous[x - channels] : 0;
      let prediction = 0;
      if (filter === 1) prediction = left;
      else if (filter === 2) prediction = above;
      else if (filter === 3) prediction = Math.floor((left + above) / 2);
      else if (filter === 4) {
        const p = left + above - corner;
        const pa = Math.abs(p - left), pb = Math.abs(p - above), pc = Math.abs(p - corner);
        prediction = pa <= pb && pa <= pc ? left : pb <= pc ? above : corner;
      } else if (filter !== 0) throw new Error(`unsupported PNG filter ${filter}`);
      row[x] = (row[x] + prediction) & 255;
    }
    if (colorType === 6) {
      for (let x = 3; x < stride; x += 4) if (row[x] !== 255) throw new Error("Icon artwork must be fully opaque");
    }
    rows.push(row);
    previous = row;
  }
  return { width, height, channels, rows };
}

function chunk(type, data) {
  const block = Buffer.alloc(data.length + 12);
  block.writeUInt32BE(data.length);
  block.write(type, 4, "ascii");
  data.copy(block, 8);
  block.writeUInt32BE(zlib.crc32(block.subarray(4, -4)), block.length - 4);
  return block;
}

// Mask AFTER rasterization. Sampling a pre-rounded icon can turn low-alpha
// texels into black/white fringes. Partial pixels retain the opaque artwork's RGB.
export function roundedIcon(data, radiusFraction) {
  const { width, height, channels, rows } = readOpaqueIcon(data);
  if (width !== height) throw new Error("Expected square artwork");
  const radius = width * radiusFraction;
  const stride = width * 4 + 1;
  const scanlines = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const line = scanlines.subarray(y * stride, (y + 1) * stride);
    line[0] = 1; // PNG Sub filter
    for (let x = 0; x < width; x++) {
      const dx = Math.max(0, radius - Math.min(x + 0.5, width - x - 0.5));
      const dy = Math.max(0, radius - Math.min(y + 0.5, height - y - 0.5));
      const alpha = Math.round(255 * Math.max(0, Math.min(1, radius + 0.5 - Math.hypot(dx, dy))));
      if (!alpha) continue;
      const i = 1 + 4 * x;
      rows[y].copy(line, i, channels * x, channels * x + 3);
      line[i + 3] = alpha;
    }
    for (let i = line.length - 1; i >= 5; i--) line[i] -= line[i - 4];
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    data.subarray(0, 8), chunk("IHDR", header),
    chunk("IDAT", zlib.deflateSync(scanlines, { level: 9 })), chunk("IEND", Buffer.alloc(0)),
  ]);
}
