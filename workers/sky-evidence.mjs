// Keep observations separate from the provider's hourly weather and alert logic.
export function stationSky(properties) {
  const layers = Array.isArray(properties.cloudLayers) ? properties.cloudLayers : [];
  const bases = layers.filter(layer => ["BKN", "OVC"].includes(layer?.amount)
    && layer?.base?.unitCode === "wmoUnit:m" && Number.isFinite(layer.base.value)
    && layer.base.value >= 0 && layer.base.value <= 18000).map(layer => layer.base.value);
  // Only typed cloud groups in the METAR body. Remarks may describe a
  // distant storm or conditions at another site.
  const body = String(properties.rawMessage || "").slice(0, 512).split(/\bRMK\b/)[0];
  const towers = /\b(?:FEW|SCT|BKN|OVC)\d{3}(?:TCU|CB)\b/.test(body);
  return { ...(bases.length ? { ceilingMeters: Math.min(...bases) } : {}),
    ...(towers ? { convectiveCloud: true } : {}) };
}

// Sample only a coarse regional tile, never a device coordinate. GIBS
// imagery lags acquisition. No substitution of the latest frame for a
// missing timestamp, and no synthetic clear sky in a coverage gap.
export async function infraredTile(latitude, longitude, nowMs, fetcher) {
  if (latitude < 24 || latitude > 50 || longitude < -125 || longitude > -66) return null;
  const x = Math.round(longitude * 4) / 4, y = Math.round(latitude * 4) / 4;
  const observedAtMs = (Math.floor(nowMs / 600000) - 5) * 600000;
  const satellite = x < -107 ? "West" : "East";
  const params = new URLSearchParams({
    SERVICE: "WMS", VERSION: "1.1.1", REQUEST: "GetMap", STYLES: "", SRS: "EPSG:4326",
    LAYERS: `GOES-${satellite}_ABI_Band13_Clean_Infrared`,
    BBOX: [x - 0.25, y - 0.25, x + 0.25, y + 0.25].join(","),
    WIDTH: "16", HEIGHT: "16", FORMAT: "image/png", TRANSPARENT: "TRUE",
    TIME: new Date(observedAtMs).toISOString().replace(".000Z", "Z")
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const result = await fetcher(`https://gibs.earthdata.nasa.gov/wms/epsg4326/best/wms.cgi?${params}`,
      { signal: controller.signal, cf: { cacheTtl: 600 } });
    if (!result.ok || !result.headers.get("Content-Type")?.startsWith("image/png")) return null;
    const png = new Uint8Array(await result.arrayBuffer());
    if (png.length < 33 || png.length > 4096 || png[0] !== 137 || png[1] !== 80) return null;
    const header = new DataView(png.buffer);
    if (header.getUint32(16) !== 16 || header.getUint32(20) !== 16) return null;
    return { observedAtMs, png: btoa(String.fromCharCode(...png)) };
  } finally {
    clearTimeout(timer);
  }
}
