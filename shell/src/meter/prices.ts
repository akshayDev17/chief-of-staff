// What a container's time costs at Cloudflare's published prices (design-v3
// 11.5, 12.1; T23). The prices and instance types are data, read by hand
// from Cloudflare's own pages, with their source and the date they were read
// (prices/cloudflare-containers.json); every readout shows them.
//
//   containerUse(size, ms) -> ContainerUse | undefined   undefined: no instance type of that name
//   billedMs(ms) -> number                               rounded up to Cloudflare's 10 ms tick
//
// The figures over-count rather than under-count (design-v3 11.5):
// - memory and disk at the instance type's provisioned size, which is how
//   Cloudflare bills them;
// - CPU as if busy the whole time, though Cloudflare bills "active usage
//   only";
// - every 10 ms tick begun counts whole ("billed for every 10ms");
// - at the full rate, before the account's monthly included amounts: those
//   are the whole Cloudflare account's, and the owner's own runs use them
//   first, so no single account's meter may count them (design-v3 11.5).

import table from "../../prices/cloudflare-containers.json";

export const CLOUDFLARE_PRICES = table;

export interface InstanceType {
  vcpu: number;
  memoryGiB: number;
  diskGB: number;
  // As Cloudflare's table writes it, e.g. "1/4 vCPU, 1 GiB, 4 GB".
  as: string;
}

const TYPES: Record<string, InstanceType> = table.instanceTypes.types;

export const instanceType = (size: string): InstanceType | undefined => (Object.hasOwn(TYPES, size) ? TYPES[size] : undefined);

// The resources a stretch of container time used, and their cost.
export interface ContainerUse {
  memoryGiBSeconds: number;
  vcpuSeconds: number;
  diskGBSeconds: number;
  usd: number;
}

const TICK = table.rates.billedEveryMs;

export const billedMs = (ms: number): number => (ms <= 0 ? 0 : Math.ceil(ms / TICK) * TICK);

export function containerUse(size: string, ms: number): ContainerUse | undefined {
  const type = instanceType(size);
  if (!type) return undefined;
  const seconds = ms / 1000;
  const memoryGiBSeconds = type.memoryGiB * seconds;
  const vcpuSeconds = type.vcpu * seconds;
  const diskGBSeconds = type.diskGB * seconds;
  const { usdPerGiBSecond, usdPerVcpuSecond, usdPerGBSecond } = table.rates;
  return { memoryGiBSeconds, vcpuSeconds, diskGBSeconds, usd: memoryGiBSeconds * usdPerGiBSecond + vcpuSeconds * usdPerVcpuSecond + diskGBSeconds * usdPerGBSecond };
}
