import { create } from "qrcode";

/** A QR code as an SVG path: one unit is one of its squares, `size` of them a side. */
export interface DrawnCode {
  path: string;
  size: number;
}

export function drawCode(text: string): DrawnCode {
  const { size, data } = create(text, { errorCorrectionLevel: "M" }).modules;
  let path = "";
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (!data[y * size + x]) continue;
      const from = x;
      while (x < size && data[y * size + x]) x++;
      path += `M${from} ${y}h${x - from}v1h${from - x}z`;
    }
  }
  return { path, size };
}

const PICTURE_WIDTH = 1000;
/** Scanners need four squares of white around a code. */
const QUIET_ZONE = 4;
const NAME_PX = 48;
const ADDRESS_PX = 28;

/** The code with the name and the address under it, to be sent or printed. */
export async function drawPicture({ path, size }: DrawnCode, name: string, address: string): Promise<Blob> {
  const canvas = document.createElement("canvas");
  // Whole pixels, or the edges get grey.
  const square = Math.floor(PICTURE_WIDTH / (size + 2 * QUIET_ZONE));
  const codeEnd = square * (size + 2 * QUIET_ZONE);
  canvas.width = PICTURE_WIDTH;
  canvas.height = codeEnd + (name ? NAME_PX * 1.5 : 0) + ADDRESS_PX * 3;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("no canvas");
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);

  context.fillStyle = "#000";
  context.save();
  context.translate(Math.floor((PICTURE_WIDTH - size * square) / 2), QUIET_ZONE * square);
  context.scale(square, square);
  context.fill(new Path2D(path));
  context.restore();

  const widest = PICTURE_WIDTH * 0.9;
  context.textAlign = "center";
  context.textBaseline = "top";
  if (name) {
    context.font = `600 ${NAME_PX}px system-ui, sans-serif`;
    context.fillText(name, PICTURE_WIDTH / 2, codeEnd, widest);
  }
  context.font = `${ADDRESS_PX}px system-ui, sans-serif`;
  context.fillText(address, PICTURE_WIDTH / 2, canvas.height - ADDRESS_PX * 2.5, widest);

  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => { if (blob) resolve(blob); else reject(new Error("no picture")); }, "image/png");
  });
}
