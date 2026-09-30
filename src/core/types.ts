export type ScanResult =
  | { clean: true; unavailable?: false }
  | { clean: false; unavailable?: boolean };
