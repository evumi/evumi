import { useMemo } from "react";
import { qrMatrix } from "../../lib/qr";

/** A QR code as SVG. Always dark on white with a quiet zone, so scanners read it in either theme. */
export function QrCode({ value, label, className }: { value: string; label: string; className?: string }) {
  const { size, path } = useMemo(() => {
    const matrix = qrMatrix(value), quiet = 4;
    let d = "";
    matrix.forEach((row, y) => row.forEach((dark, x) => { if (dark) d += `M${x + quiet} ${y + quiet}h1v1h-1z`; }));
    return { size: matrix.length + quiet * 2, path: d };
  }, [value]);
  return <svg role="img" aria-label={label} viewBox={`0 0 ${size} ${size}`} shapeRendering="crispEdges" className={className}>
    <rect width={size} height={size} fill="#fff"/>
    <path d={path} fill="#000"/>
  </svg>;
}
