/** Detect checkout weights using receipt evidence, independent of package size. */
export function isCheckoutWeight(item: {
  baseUnit: string;
  rawName: string;
  quantity: number;
  unitPrice: number;
  totalPrice: number;
  unitMeasure: number;
  isVariableWeight?: boolean;
}): boolean {
  if (item.baseUnit !== "KG") return false;
  // A printed package size describes a fixed SKU, including 420g shrinkflation packs.
  if (/\b\d+(?:[.,]\d+)?\s*(?:G|GR|KG)\b/i.test(item.rawName)) return false;
  if (item.isVariableWeight !== undefined) return item.isVariableWeight;
  if (item.quantity > 0 && !Number.isInteger(item.quantity)) return true;
  return item.unitPrice > 0 && item.unitMeasure > 0 &&
    Math.abs(item.unitPrice * item.unitMeasure - item.totalPrice) <= 0.02 &&
    Math.abs(item.unitPrice * item.quantity - item.totalPrice) > 0.02;
}
