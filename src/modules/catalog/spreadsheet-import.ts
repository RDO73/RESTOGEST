import zlib from 'node:zlib';

export type CatalogProductType = 'finished_good' | 'raw_material' | 'semi_finished' | 'service';
export type CatalogTrackingMode = 'direct' | 'recipe_on_sale' | 'none';

export interface ParsedCatalogImportRow {
  lineNumber: number;
  name: string;
  category: string;
  productType: CatalogProductType;
  inventoryTracking: CatalogTrackingMode;
  sellingPrice: number;
  costPrice: number;
  unit: string;
  minStockAlert: number;
  description: string | null;
  isDuplicateInFile: boolean;
  isDuplicateExisting?: boolean;
  isDuplicate?: boolean;
}

export interface CatalogImportLineError {
  lineNumber: number;
  productName?: string;
  message: string;
}

export interface ParsedSpreadsheetResult {
  format: 'csv' | 'xlsx';
  rows: ParsedCatalogImportRow[];
  errors: CatalogImportLineError[];
  /** Étape 3 : colonne « coût » présente mais ignorée (importateur sans droit catalog:cost). */
  costColumnIgnored?: boolean;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_m, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function escapeXml(raw: string): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Extrait les entrées XML d'une archive ZIP (.xlsx) via le répertoire central (EOCD).
 * Rejette proprement les fichiers corrompus, tronqués ou chiffrés.
 */
function extractZipEntries(zipBuf: Buffer): Map<string, Buffer> {
  if (zipBuf.length < 22 || zipBuf.readUInt32LE(0) !== 0x04034b50) {
    throw new Error('Fichier Excel (.xlsx) invalide ou corrompu (signature ZIP absente).');
  }

  let eocdOffset = -1;
  const minSearch = Math.max(0, zipBuf.length - 65558);
  for (let i = zipBuf.length - 22; i >= minSearch; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Fichier Excel (.xlsx) corrompu ou tronqué (fin d’archive introuvable).');
  }

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuf.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);

  if (cdOffset + cdSize > zipBuf.length || totalEntries > 2000) {
    throw new Error('Structure interne du fichier Excel (.xlsx) invalide.');
  }

  const entries = new Map<string, Buffer>();
  let ptr = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (ptr + 46 > zipBuf.length || zipBuf.readUInt32LE(ptr) !== 0x02014b50) {
      throw new Error('Répertoire central du fichier Excel (.xlsx) corrompu.');
    }
    const flags = zipBuf.readUInt16LE(ptr + 8);
    if ((flags & 0x01) !== 0) {
      throw new Error('Les fichiers Excel protégés par mot de passe ne sont pas supportés.');
    }
    const compressionMethod = zipBuf.readUInt16LE(ptr + 10);
    const compressedSize = zipBuf.readUInt32LE(ptr + 20);
    const uncompressedSize = zipBuf.readUInt32LE(ptr + 24);
    const nameLen = zipBuf.readUInt16LE(ptr + 28);
    const extraLen = zipBuf.readUInt16LE(ptr + 30);
    const commentLen = zipBuf.readUInt16LE(ptr + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(ptr + 42);

    const entryName = zipBuf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    ptr += 46 + nameLen + extraLen + commentLen;

    if (entryName.endsWith('/')) continue;
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > 15 * 1024 * 1024) {
      throw new Error('Le fichier Excel décompressé dépasse la taille maximale autorisée (15 Mo).');
    }

    if (localHeaderOffset + 30 > zipBuf.length || zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error('En-tête local ZIP corrompu dans le fichier Excel.');
    }
    const localNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > zipBuf.length) {
      throw new Error('Données compressées tronquées dans le fichier Excel.');
    }

    const rawSlice = zipBuf.subarray(dataStart, dataEnd);
    if (compressionMethod === 0) {
      entries.set(entryName, Buffer.from(rawSlice));
    } else if (compressionMethod === 8) {
      try {
        entries.set(entryName, zlib.inflateRawSync(rawSlice, { maxOutputLength: 15 * 1024 * 1024 }));
      } catch {
        throw new Error(`Flux compressé corrompu dans le fichier Excel (${entryName}).`);
      }
    } else {
      throw new Error(`Méthode de compression ZIP non supportée (${compressionMethod}).`);
    }
  }

  return entries;
}

function colLettersToIndex(letters: string): number {
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

function parseXlsxGrid(xlsxBuf: Buffer): string[][] {
  const entries = extractZipEntries(xlsxBuf);

  // Table des chaînes partagées (optionnelle si inlineStr est utilisé)
  const sharedStrings: string[] = [];
  const sstBuf = entries.get('xl/sharedStrings.xml');
  if (sstBuf) {
    const sstXml = sstBuf.toString('utf8');
    const siRegex = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
    let siMatch: RegExpExecArray | null;
    while ((siMatch = siRegex.exec(sstXml)) !== null) {
      const inner = siMatch[1];
      const tParts: string[] = [];
      const tRegex = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
      let tMatch: RegExpExecArray | null;
      while ((tMatch = tRegex.exec(inner)) !== null) {
        tParts.push(decodeXmlEntities(tMatch[1]));
      }
      sharedStrings.push(tParts.join(''));
    }
  }

  // Trouver la première feuille de calcul
  let sheetBuf = entries.get('xl/worksheets/sheet1.xml');
  if (!sheetBuf) {
    for (const [k, v] of entries.entries()) {
      if (/^xl\/worksheets\/sheet\d+\.xml$/i.test(k)) {
        sheetBuf = v;
        break;
      }
    }
  }
  if (!sheetBuf) {
    throw new Error('Aucune feuille de calcul trouvée dans le fichier Excel (.xlsx).');
  }

  const sheetXml = sheetBuf.toString('utf8');
  const rows: string[][] = [];
  const rowRegex = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  let rowMatch: RegExpExecArray | null;

  while ((rowMatch = rowRegex.exec(sheetXml)) !== null) {
    const rowInner = rowMatch[1];
    const rowCells: string[] = [];
    const cellRegex = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cellMatch: RegExpExecArray | null;
    let nextCol = 0;

    while ((cellMatch = cellRegex.exec(rowInner)) !== null) {
      const attrs = cellMatch[1] || '';
      const inner = cellMatch[2] || '';
      const refMatch = attrs.match(/\br="([A-Z]+)\d+"/);
      const typeMatch = attrs.match(/\bt="([^"]+)"/);
      const colIdx = refMatch ? colLettersToIndex(refMatch[1]) : nextCol;
      nextCol = colIdx + 1;

      const cellType = typeMatch ? typeMatch[1] : '';
      let val = '';

      if (cellType === 'inlineStr') {
        const tParts: string[] = [];
        const tRegex = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
        let tm: RegExpExecArray | null;
        while ((tm = tRegex.exec(inner)) !== null) {
          tParts.push(decodeXmlEntities(tm[1]));
        }
        val = tParts.join('');
      } else {
        const vMatch = inner.match(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/);
        const rawV = vMatch ? decodeXmlEntities(vMatch[1]).trim() : '';
        if (cellType === 's') {
          const sIdx = Number.parseInt(rawV, 10);
          val = Number.isFinite(sIdx) && sharedStrings[sIdx] !== undefined ? sharedStrings[sIdx] : '';
        } else if (cellType === 'b') {
          val = rawV === '1' ? 'TRUE' : 'FALSE';
        } else {
          val = rawV;
        }
      }

      while (rowCells.length <= colIdx) rowCells.push('');
      rowCells[colIdx] = val.trim();
    }

    if (rowCells.some((c) => c !== '')) {
      rows.push(rowCells);
    }
  }

  return rows;
}

function decodeCsvBuffer(buf: Buffer): string {
  if (buf.length === 0) return '';
  // Détection binaire / fichier non texte (octets nuls hors UTF-16)
  let zeroBytes = 0;
  for (let i = 0; i < Math.min(buf.length, 4096); i++) {
    if (buf[i] === 0) zeroBytes++;
  }
  if (zeroBytes > 0) {
    // Support UTF-16LE BOM
    if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
      return buf.subarray(2).toString('utf16le');
    }
    throw new Error('Encodage ou fichier binaire invalide pour un fichier CSV (utilisez UTF-8 ou .xlsx).');
  }

  // Vérifier si UTF-8 valide (sans caractère de remplacement U+FFFD)
  let utf8 = buf.toString('utf8');
  if (utf8.charCodeAt(0) === 0xfeff) {
    utf8 = utf8.slice(1);
  }
  if (utf8.includes('\uFFFD')) {
    // Repli Windows-1252 / Latin-1 fréquent dans les exports Excel francophones (é, è, ê, à, ç)
    return buf.toString('latin1');
  }
  return utf8;
}

function parseCsvGrid(csvBuf: Buffer): string[][] {
  const rawText = decodeCsvBuffer(csvBuf);
  const lines = rawText
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .filter((l) => l.trim().length > 0);

  if (lines.length === 0) return [];

  const first = lines[0];
  const semiCount = (first.match(/;/g) || []).length;
  const commaCount = (first.match(/,/g) || []).length;
  const tabCount = (first.match(/\t/g) || []).length;
  const sep = tabCount > semiCount && tabCount > commaCount ? '\t' : semiCount >= commaCount && semiCount > 0 ? ';' : ',';

  return lines.map((line) => {
    const cols: string[] = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === sep && !inQuotes) {
        cols.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    cols.push(cur.trim());
    return cols;
  });
}

function normalizeHeader(h: string): string {
  return String(h || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9_]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
}

function resolveProductType(raw: string | undefined): CatalogProductType | null {
  if (!raw || !raw.trim()) return 'finished_good';
  const v = normalizeHeader(raw);
  if (['finished_good', 'produit_fini', 'produit_a_vendre', 'a_vendre', 'vente', 'plat', 'produit', 'boisson', 'patisserie'].includes(v)) {
    return 'finished_good';
  }
  if (['raw_material', 'matiere_premiere', 'matieres_premieres', 'ingredient', 'intrant', 'matiere'].includes(v)) {
    return 'raw_material';
  }
  if (['semi_finished', 'semi_fini', 'preparation', 'preparation_intermediaire'].includes(v)) {
    return 'semi_finished';
  }
  if (['service', 'prestation'].includes(v)) {
    return 'service';
  }
  return null;
}

function resolveTrackingMode(raw: string | undefined, productType: CatalogProductType): CatalogTrackingMode | null {
  if (!raw || !raw.trim()) {
    return productType === 'raw_material' || productType === 'semi_finished' ? 'direct' : 'none';
  }
  const v = normalizeHeader(raw);
  if (['direct', 'stock', 'stock_direct', 'oui'].includes(v)) return 'direct';
  if (['recipe_on_sale', 'recette', 'fiche_technique', 'recipe', 'par_fiche_recette', 'par_recette', 'selon_recette', 'fiche_recette'].includes(v)) return 'recipe_on_sale';
  if (['none', 'aucun', 'sans', 'sans_suivi', 'sans_suivi_stock', 'sans_suivi_de_stock', 'pas_de_suivi', 'non'].includes(v)) return 'none';
  return null;
}

function parseStrictNumber(raw: string | undefined, defaultVal = 0): number | null {
  if (raw === undefined || raw.trim() === '') return defaultVal;
  const cleaned = raw.trim().replace(/\s/g, '').replace(',', '.');
  if (!/^-?\d+(\.\d+)?$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

export function parseCatalogSpreadsheet(params: {
  fileName: string;
  buffer: Buffer;
  existingProductNames?: Iterable<string>;
  /** Étape 3 : sans catalog:cost, la colonne coût n'est pas lue (coût 0 ; fixé ensuite par le propriétaire ou les réceptions). */
  ignoreCost?: boolean;
}): ParsedSpreadsheetResult {
  const lowerName = String(params.fileName || '').trim().toLowerCase();
  const isXlsx = lowerName.endsWith('.xlsx');
  const isCsv = lowerName.endsWith('.csv') || lowerName.endsWith('.txt');

  if (!isXlsx && !isCsv) {
    throw new Error('Format de fichier non autorisé. Seuls les fichiers .csv et Excel .xlsx sont acceptés.');
  }

  if (!params.buffer || params.buffer.length === 0) {
    throw new Error('Le fichier sélectionné est vide.');
  }

  if (params.buffer.length > 4 * 1024 * 1024) {
    throw new Error('Le fichier dépasse la taille maximale autorisée (4 Mo).');
  }

  const grid = isXlsx ? parseXlsxGrid(params.buffer) : parseCsvGrid(params.buffer);
  if (grid.length === 0) {
    throw new Error('Le fichier ne contient aucune ligne exploitable.');
  }
  if (grid.length < 2) {
    return {
      format: isXlsx ? 'xlsx' : 'csv',
      rows: [],
      errors: [{ lineNumber: 1, message: 'Le fichier contient uniquement un en-tête sans aucun produit à importer.' }],
    };
  }

  const headers = grid[0].map(normalizeHeader);
  const findCol = (aliases: string[]) => headers.findIndex((h) => aliases.includes(h));

  const idx = {
    name: findCol(['nom', 'name', 'produit', 'libelle', 'article', 'designation']),
    category: findCol(['categorie', 'category', 'famille']),
    // Lot D (D4) : en-têtes en français du modèle (« Prix de vente », « Coût d'achat »…) ; anciens noms toujours lus.
    type: findCol(['type', 'product_type', 'type_produit', 'nature']),
    price: findCol(['prix', 'prix_vente', 'prix_de_vente', 'price', 'selling_price', 'tarif']),
    cost: findCol(['cout', 'cout_unitaire', 'pmp', 'cost', 'cost_price', 'prix_achat', 'prix_d_achat', 'cout_d_achat', 'cout_achat']),
    unit: findCol(['unite', 'unit', 'conditionnement']),
    tracking: findCol(['suivi', 'tracking', 'inventory_tracking', 'suivi_stock', 'suivi_du_stock']),
    alert: findCol(['seuil', 'seuil_alerte', 'seuil_d_alerte', 'alerte', 'min_stock_alert']),
    description: findCol(['description', 'details', 'notes']),
  };

  if (idx.name < 0) {
    return {
      format: isXlsx ? 'xlsx' : 'csv',
      rows: [],
      errors: [
        {
          lineNumber: 1,
          message: 'Colonne obligatoire « Nom » absente de la première ligne. Utilisez le modèle : Nom, Catégorie, Type, Prix de vente, Coût d’achat, Unité, Suivi du stock, Seuil d’alerte, Description.',
        },
      ],
    };
  }

  if (idx.price < 0 && idx.cost < 0) {
    return {
      format: isXlsx ? 'xlsx' : 'csv',
      rows: [],
      errors: [
        {
          lineNumber: 1,
          message: 'Colonne « Prix de vente » (ou « Coût d’achat ») absente de la première ligne. Vérifiez les colonnes de votre fichier.',
        },
      ],
    };
  }

  const costColumnIgnored = params.ignoreCost === true && idx.cost >= 0;
  if (params.ignoreCost === true) idx.cost = -1;

  const existingSet = new Set(
    Array.from(params.existingProductNames || []).map((n) => String(n || '').trim().toLowerCase())
  );
  const seenInFile = new Set<string>();
  const rows: ParsedCatalogImportRow[] = [];
  const errors: CatalogImportLineError[] = [];

  for (let r = 1; r < grid.length; r++) {
    const cols = grid[r];
    const lineNumber = r + 1;
    if (!cols || cols.every((c) => !String(c || '').trim())) continue;

    const name = String(cols[idx.name] || '').trim();
    if (!name) {
      errors.push({ lineNumber, message: `Ligne ${lineNumber} : le nom du produit est obligatoire.` });
      continue;
    }
    if (name.length > 160) {
      errors.push({ lineNumber, productName: name.slice(0, 40), message: `Ligne ${lineNumber} : nom trop long (max 160 caractères).` });
      continue;
    }

    const productType = resolveProductType(idx.type >= 0 ? cols[idx.type] : undefined);
    if (!productType) {
      errors.push({
        lineNumber,
        productName: name,
        message: `Ligne ${lineNumber} (${name}) : type « ${cols[idx.type]} » invalide (valeurs acceptées : Produit à vendre, Matière première, Préparation intermédiaire, Service).`,
      });
      continue;
    }

    const inventoryTracking = resolveTrackingMode(idx.tracking >= 0 ? cols[idx.tracking] : undefined, productType);
    if (!inventoryTracking) {
      errors.push({
        lineNumber,
        productName: name,
        message: `Ligne ${lineNumber} (${name}) : mode de suivi « ${cols[idx.tracking]} » invalide (valeurs acceptées : Stock direct, Par fiche recette, Sans suivi stock).`,
      });
      continue;
    }

    if (productType === 'service' && inventoryTracking !== 'none') {
      errors.push({
        lineNumber,
        productName: name,
        message: `Ligne ${lineNumber} (${name}) : un service n’a pas de stock (mettez « Sans suivi stock »).`,
      });
      continue;
    }

    const sellingPrice = parseStrictNumber(idx.price >= 0 ? cols[idx.price] : undefined, 0);
    if (sellingPrice === null || sellingPrice < 0) {
      errors.push({
        lineNumber,
        productName: name,
        message: `Ligne ${lineNumber} (${name}) : prix de vente « ${idx.price >= 0 ? cols[idx.price] : ''} » invalide (mettez un nombre, 0 ou plus).`,
      });
      continue;
    }

    if ((productType === 'finished_good' || productType === 'service') && sellingPrice <= 0) {
      errors.push({
        lineNumber,
        productName: name,
        message: `Ligne ${lineNumber} (${name}) : un ${productType === 'service' ? 'service' : 'produit à vendre'} doit avoir un prix de vente supérieur à 0.`,
      });
      continue;
    }

    const costPrice = parseStrictNumber(idx.cost >= 0 ? cols[idx.cost] : undefined, 0);
    if (costPrice === null || costPrice < 0) {
      errors.push({
        lineNumber,
        productName: name,
        message: `Ligne ${lineNumber} (${name}) : coût d’achat « ${idx.cost >= 0 ? cols[idx.cost] : ''} » invalide (mettez un nombre, 0 ou plus).`,
      });
      continue;
    }

    const minStockAlert = parseStrictNumber(idx.alert >= 0 ? cols[idx.alert] : undefined, 5);
    if (minStockAlert === null || minStockAlert < 0) {
      errors.push({
        lineNumber,
        productName: name,
        message: `Ligne ${lineNumber} (${name}) : seuil d’alerte « ${idx.alert >= 0 ? cols[idx.alert] : ''} » invalide (mettez un nombre, 0 ou plus).`,
      });
      continue;
    }

    const normName = name.toLowerCase();
    const isDuplicateInFile = seenInFile.has(normName);
    const isDuplicateExisting = existingSet.has(normName);
    seenInFile.add(normName);

    rows.push({
      lineNumber,
      name,
      category: idx.category >= 0 ? String(cols[idx.category] || '').trim() : '',
      productType,
      inventoryTracking,
      sellingPrice,
      costPrice,
      unit: idx.unit >= 0 && String(cols[idx.unit] || '').trim() ? String(cols[idx.unit]).trim().slice(0, 24) : 'pièce',
      minStockAlert,
      description:
        idx.description >= 0 && String(cols[idx.description] || '').trim()
          ? String(cols[idx.description]).trim().slice(0, 400)
          : null,
      isDuplicateInFile,
      isDuplicateExisting,
      isDuplicate: isDuplicateInFile || isDuplicateExisting,
    });
  }

  return {
    format: isXlsx ? 'xlsx' : 'csv',
    rows,
    errors,
    ...(costColumnIgnored ? { costColumnIgnored: true } : {}),
  };
}

/**
 * Construit une archive ZIP minimale conforme OpenXML (.xlsx) lisible par Excel, LibreOffice et Google Sheets.
 */
function buildZipArchive(files: Array<{ name: string; content: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, 'utf8');
    const uncompressed = file.content;
    const compressed = zlib.deflateRawSync(uncompressed);
    const fileCrc = crc32(uncompressed);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed 2.0
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 flag
    localHeader.writeUInt16LE(8, 8); // deflate
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0x5821, 12);
    localHeader.writeUInt32LE(fileCrc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressed);

    const cdHeader = Buffer.alloc(46);
    cdHeader.writeUInt32LE(0x02014b50, 0);
    cdHeader.writeUInt16LE(20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt16LE(0x0800, 8);
    cdHeader.writeUInt16LE(8, 10);
    cdHeader.writeUInt16LE(0, 12);
    cdHeader.writeUInt16LE(0x5821, 14);
    cdHeader.writeUInt32LE(fileCrc, 16);
    cdHeader.writeUInt32LE(compressed.length, 20);
    cdHeader.writeUInt32LE(uncompressed.length, 24);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt16LE(0, 30);
    cdHeader.writeUInt16LE(0, 32);
    cdHeader.writeUInt16LE(0, 34);
    cdHeader.writeUInt16LE(0, 36);
    cdHeader.writeUInt32LE(0, 38);
    cdHeader.writeUInt32LE(offset, 42);

    cdParts.push(cdHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function indexToColLetters(idx: number): string {
  let n = idx + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export function buildXlsxFromRows(rows: Array<Array<string | number>>): Buffer {
  const sheetRowsXml = rows
    .map((row, rIdx) => {
      const cellsXml = row
        .map((cell, cIdx) => {
          const ref = `${indexToColLetters(cIdx)}${rIdx + 1}`;
          if (typeof cell === 'number' && Number.isFinite(cell)) {
            return `<c r="${ref}"><v>${cell}</v></c>`;
          }
          return `<c r="${ref}" t="inlineStr"><is><t>${escapeXml(String(cell ?? ''))}</t></is></c>`;
        })
        .join('');
      return `<row r="${rIdx + 1}">${cellsXml}</row>`;
    })
    .join('');

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>`;

  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Catalogue MyRestoGest" sheetId="1" r:id="rId1"/>
  </sheets>
</workbook>`;

  const wbRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>`;

  const sheet1 = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>${sheetRowsXml}</sheetData>
</worksheet>`;

  return buildZipArchive([
    { name: '[Content_Types].xml', content: Buffer.from(contentTypes, 'utf8') },
    { name: '_rels/.rels', content: Buffer.from(rootRels, 'utf8') },
    { name: 'xl/workbook.xml', content: Buffer.from(workbook, 'utf8') },
    { name: 'xl/_rels/workbook.xml.rels', content: Buffer.from(wbRels, 'utf8') },
    { name: 'xl/worksheets/sheet1.xml', content: Buffer.from(sheet1, 'utf8') },
  ]);
}

export function getCatalogSampleRows(currency = 'XOF'): Array<Array<string | number>> {
  const isGnf = String(currency).toUpperCase() === 'GNF';
  return [
    ['Nom', 'Catégorie', 'Type', 'Prix de vente', 'Coût d’achat', 'Unité', 'Suivi du stock', 'Seuil d’alerte', 'Description'],
    [
      'Thiéboudienne Rouge',
      'Plats Principaux',
      'Produit à vendre',
      isGnf ? 55000 : 3500,
      isGnf ? 22000 : 1400,
      'plat',
      'Sans suivi stock',
      5,
      'Riz au poisson traditionnel et légumes du jour',
    ],
    [
      'Jus de Bissap 50cl',
      'Boissons',
      'Produit à vendre',
      isGnf ? 15000 : 1000,
      isGnf ? 5000 : 350,
      'bouteille',
      'Stock direct',
      10,
      'Jus naturel aux fleurs d’hibiscus fraîches',
    ],
    [
      'Farine Pâtissière T55',
      'Matières Premières',
      'Matière première',
      0,
      isGnf ? 12000 : 750,
      'kg',
      'Stock direct',
      15,
      'Ingrédient boulangerie — non affiché en caisse ni sur le menu QR',
    ],
    [
      'Pâte Feuilletée Maison',
      'Préparations',
      'Préparation intermédiaire',
      0,
      isGnf ? 28000 : 1800,
      'kg',
      'Stock direct',
      4,
      'Préparation intermédiaire laboratoire',
    ],
  ];
}

export function buildCatalogTemplateXlsx(currency = 'XOF'): Buffer {
  return buildXlsxFromRows(getCatalogSampleRows(currency));
}

export function buildCatalogTemplateCsv(currency = 'XOF'): string {
  const rows = getCatalogSampleRows(currency);
  const csvBody = rows
    .map((row) =>
      row
        .map((cell) => {
          const s = String(cell ?? '');
          return s.includes(';') || s.includes('"') || s.includes('\n') ? `"${s.replace(/"/g, '""')}"` : s;
        })
        .join(';')
    )
    .join('\r\n');
  return `\uFEFF${csvBody}\r\n`;
}
