const maximumLoadedP95Ms = 500;
const maximumIncreaseRatio = 0.25;
const maximumAbsoluteIncreaseMs = 15;

export function passesWarmP95(baselineP95: number, loadedP95: number): boolean {
  const deltaMs = loadedP95 - baselineP95;
  return (
    loadedP95 < maximumLoadedP95Ms &&
    (deltaMs / baselineP95 <= maximumIncreaseRatio ||
      deltaMs <= maximumAbsoluteIncreaseMs)
  );
}
