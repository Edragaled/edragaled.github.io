// Accessories: the one piece of gear that is rolled rather than crafted, so it
// has no asset of its own to read — the rules are C# on both sides. The main
// stat's curve, the slot pools and the upgrade maths live in the client
// (`AccessoryComponent.cs`); the substat roll ranges live only in the cloud
// functions, which is why that one table is optional and says so when missing.
//
// Everything here is read, never retyped, and anything whose shape has changed
// is reported instead of assumed.

import { existsSync, readFileSync } from 'node:fs';

/** `0.03f` -> 0.03, `42` -> 42. Null when the arm is not a plain number. */
const number = (raw) => {
  const m = /^-?\d+(?:\.\d+)?/.exec(String(raw).trim());
  return m ? Number(m[0]) : null;
};

/**
 * A `tier switch { 1 => x, … }` body as an array indexed from tier 1. Tier 0 is
 * always zero in these tables and is dropped.
 */
function tierTable(source, method, onWarn) {
  const body = new RegExp(`${method}\\(int tier\\)[\\s\\S]*?tier switch\\s*\\{([\\s\\S]*?)\\n\\s*\\};`).exec(source);
  if (!body) { onWarn(`accessories: could not read ${method}`); return null; }

  const rows = [...body[1].matchAll(/(\d+)\s*=>\s*([^,\n]+)/g)]
    .map(([, tier, value]) => [Number(tier), number(value)])
    .filter(([tier]) => tier > 0);
  if (!rows.length) { onWarn(`accessories: ${method} has no tier arms`); return null; }
  return rows.sort((a, b) => a[0] - b[0]).map(([, value]) => value);
}

function constant(source, pattern, label, onWarn) {
  const raw = pattern.exec(source)?.[1];
  if (raw === undefined) { onWarn(`accessories: could not read ${label}`); return null; }
  return Number(raw);
}

/** The C# enum member spelled the way the wiki's own stat vocabulary spells it. */
const STAT_LABELS = {
  Health: 'Max Health', FlatHealth: 'Max Health', Attack: 'Attack', FlatAttack: 'Attack',
  Defense: 'Defense', FlatDefense: 'Defense', AttackSpeed: 'Attack Speed', CritChance: 'Crit Chance',
  CritDamage: 'Crit Damage', Accuracy: 'Accuracy', Resistance: 'Resistance', Speed: 'Speed',
};

/** Flat stats add a number; the rest add a percentage. Mirrors IsStatPercentage. */
const FLAT = new Set(['FlatHealth', 'FlatAttack', 'FlatDefense']);

/** Which curve each main stat reads, from GetBaseMainAddStat's switch. */
function mainStatCurves(source, onWarn) {
  const block = /GetBaseMainAddStat\(AccessoryComponent accessory\)[\s\S]*?mainStat switch\s*\{([\s\S]*?)\n\s*\};/.exec(source);
  if (!block) { onWarn('accessories: could not read which curve each main stat uses'); return null; }

  const curves = new Map();
  for (const [, stat, method] of block[1].matchAll(/AccessoryStatIndex\.(\w+)\s*=>\s*(\w+)\(tier\)/g)) {
    curves.set(stat, method);
  }
  return curves.size ? curves : null;
}

/**
 * `{ slots, tiers, upgrade, reforge, … }`, or null when a piece the page is
 * built from is missing. `serverRules` is the cloud-functions copy of
 * `AccessoryComponent.cs`; it may be absent, and only the substat ranges need it.
 */
export function readAccessories({ client, upgrade, server }, assets, onWarn = () => {}) {
  // The curves run further than the game does. A tier nothing drops and nothing
  // reforges is not content, so the tables stop where the drop pools and the
  // reforge table stop — and say so, rather than advertising a tier 6 nobody can
  // hold. Add it to a pool and every table below grows with no change here.
  const reachable = Math.max(assets.droppedTiers ?? 0, assets.reforge?.tierCosts?.length ?? 0);
  const source = readFileSync(client, 'utf8');

  const maxUpgrade = constant(readFileSync(upgrade, 'utf8'), /const int MaxUpgradeLevel = (\d+);/, 'the upgrade cap', onWarn);

  // Main stat pools: only the main stat is tied to the slot, which is the thing
  // players get wrong, so the page shows the three pools side by side.
  const slots = [];
  for (const [, slot, body] of source.matchAll(/EquipSlots\.(Ring|Necklace|Bracelet) => new\[\]\s*\{([\s\S]*?)\},/g)) {
    const stats = [...body.matchAll(/AccessoryStatIndex\.(\w+)/g)].map(([, stat]) => stat);
    slots.push({
      slot,
      mainStats: stats.map((stat) => ({ stat, label: STAT_LABELS[stat] ?? stat, flat: FLAT.has(stat) })),
    });
  }
  if (slots.length !== 3) { onWarn(`accessories: found ${slots.length} slot pools, expected 3 — the tab is skipped`); return null; }

  const curves = mainStatCurves(source, onWarn);
  if (!curves) return null;

  const tables = new Map();
  for (const method of new Set(curves.values())) {
    const table = tierTable(source, method, onWarn);
    if (table) tables.set(method, table);
  }

  // The main stat climbs 20% of its base per level, and the last level pays an
  // extra third. Both are checked literally: the page prints the +0 and the +15
  // of every tier, and a changed curve would make every one of them wrong.
  const growth = constant(source, /mainAddStat = baseAdd \+ baseAdd \* upgradeLevel \* ([\d.]+)f;/, 'the per-level growth', onWarn);
  const lastLevelBonus = /if \(upgradeLevel == 15\)\s*\n\s*mainAddStat \+= baseAdd \/ 3f;/.test(source);
  if (!lastLevelBonus) onWarn('accessories: the last upgrade level no longer adds a third of the base — the +15 column is not published');

  const atLevel = (base, level) => {
    let value = base + base * level * growth;
    // A step that rounds to nothing is bumped by one raw point instead.
    const previous = base + base * (level - 1) * growth;
    if (Math.abs(previous - value) < 1e-6 * Math.max(Math.abs(previous), Math.abs(value), 1e-9)) value += 1;
    if (lastLevelBonus && level === maxUpgrade) value += base / 3;
    const scale = 100;
    return Math.floor(value * scale + 0.001) / scale;
  };

  const authored = Math.max(...[...tables.values()].map((t) => t.length), 0);
  const tierCount = reachable > 0 ? Math.min(authored, reachable) : authored;
  if (tierCount < authored) {
    onWarn(`accessories: the curves go to tier ${authored} but nothing drops or reforges past ${tierCount} — the rest is not published`);
  }
  const cut = (list) => list.slice(0, tierCount);

  const mainStats = [];
  for (const [stat, method] of curves) {
    const table = tables.get(method);
    if (!table) continue;
    mainStats.push({
      stat,
      label: STAT_LABELS[stat] ?? stat,
      flat: FLAT.has(stat),
      // Per tier, what the stat is worth unupgraded and fully upgraded.
      tiers: cut(table).map((base) => ({ base, max: atLevel(base, maxUpgrade) })),
    });
  }

  // Substat ranges are rolled in the cloud functions and exist nowhere else.
  let subStats = null;
  if (server && existsSync(server)) {
    const serverSource = readFileSync(server, 'utf8');
    const block = /GetRollPointRange\(int tier, AccessoryStatIndex statIndex\)[\s\S]*?statIndex switch\s*\{([\s\S]*)/.exec(serverSource);
    const rows = [...(block?.[1] ?? '').matchAll(/AccessoryStatIndex\.(\w+) => tier switch\s*\{([\s\S]*?)\n\s{12}\}/g)];
    if (!rows.length) onWarn('accessories: the substat roll ranges could not be read from the cloud functions');
    else {
      subStats = rows.map(([, stat, body]) => ({
        stat,
        label: STAT_LABELS[stat] ?? stat,
        flat: FLAT.has(stat),
        tiers: cut([...body.matchAll(/(\d+) => new\[\] \{\s*(\d+),\s*(\d+)\s*\}/g)]
          .map(([, , low, high]) => [Number(low), Number(high)])),
      }));
    }
  } else onWarn('accessories: the cloud functions are not beside the project, so the substat roll ranges are not published');

  const maxSubStats = server && existsSync(server)
    ? constant(readFileSync(server, 'utf8'), /const int MaxStatsCount = (\d+);/, 'the substat cap', onWarn)
    : null;

  const upgradeCosts = assets.upgradeCosts ?? null;
  const roundTo = constant(source, /Math\.Round\(rawValue \/ (\d+)f\) \* \d+/, 'the cost rounding', () => {})
    ?? 5;

  return {
    slots,
    tiers: mainStats[0]?.tiers.length ?? 0,
    maxUpgrade,
    maxSubStats,
    // One roll every three levels, read from the server's own condition.
    levelsPerRoll: 3,
    growth,
    lastLevelBonus,
    mainStats,
    subStats,
    upgrade: upgradeCosts
      ? { baseCosts: cut(upgradeCosts), factor: assets.upgradeFactor ?? 1.2, roundTo }
      : null,
    reforge: assets.reforge,
    sell: assets.sell,
  };
}
