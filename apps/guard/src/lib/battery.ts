/** Phone makers whose battery savers stop apps in the background (common in Sierra Leone first). */
export const BATTERY_BRANDS = [
  "tecno",
  "infinix",
  "itel",
  "samsung",
  "xiaomi",
  "huawei",
  "oppo",
  "other",
] as const;
export type BatteryBrand = (typeof BATTERY_BRANDS)[number];

/** Which guide fits this phone (Redmi/Poco are Xiaomi; Honor is Huawei; Realme/OnePlus are Oppo). */
export function batteryBrand(manufacturer: string | null, brand: string | null): BatteryBrand {
  const m = `${manufacturer ?? ""} ${brand ?? ""}`.toLowerCase();
  if (m.includes("tecno")) return "tecno";
  if (m.includes("infinix")) return "infinix";
  if (m.includes("itel")) return "itel";
  if (m.includes("samsung")) return "samsung";
  if (/xiaomi|redmi|poco/.test(m)) return "xiaomi";
  if (/huawei|honor/.test(m)) return "huawei";
  if (/oppo|realme|oneplus/.test(m)) return "oppo";
  return "other";
}
