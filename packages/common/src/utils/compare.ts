/** For `sort()`: the order `sort()` has without a compare function (code units). Not localeCompare, whose order depends on the machine. */
export const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
