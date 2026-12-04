interface CatalogPriceSighting {
  purchaseDate: string;
  storeSlug: string;
  storeName: string;
  storeBrandHex: string;
  unitPrice: number;
  pricePerBaseUnit: number;
}

/** Shared price history contains one mean per store/month and no transaction metadata. */
export function aggregateCatalogSightings(items: CatalogPriceSighting[]) {
  const groups = new Map<string, CatalogPriceSighting[]>();
  for (const item of items) {
    const key = `${item.storeSlug}:${item.purchaseDate.slice(0, 7)}`;
    const group = groups.get(key) || [];
    group.push(item);
    groups.set(key, group);
  }
  return [...groups.values()].map((group) => ({
    storeSlug: group[0].storeSlug,
    storeName: group[0].storeName,
    storeBrandHex: group[0].storeBrandHex,
    purchaseDate: `${group[0].purchaseDate.slice(0, 7)}-01T00:00:00.000Z`,
    quantity: 1,
    unitMeasure: 1,
    rawName: "",
    unitPrice:
      group.reduce((sum, item) => sum + item.unitPrice, 0) / group.length,
    pricePerBaseUnit:
      group.reduce((sum, item) => sum + item.pricePerBaseUnit, 0) /
      group.length,
  }));
}
