export interface SpoolDetails {
  material: string | null;
  color: string | null;
}

export interface AmsSlot extends SpoolDetails {
  unit: number;
  slot: number;
  state: 'empty' | 'loaded' | 'scanning' | 'unknown' | 'stale';
  estimatedPercent: number | null;
}

export interface AmsSwatch {
  unit: number;
  slot: number;
  material: string;
  hex: string;
  color: string;
  available: boolean;
}

export interface PrinterStatus {
  printerId: string;
  connection: 'disconnected' | 'waiting' | 'receiving' | 'stale';
  lastReportAt: string | null;
  job: { state: string | null; progressPercent: number | null };
  activeAttempt: {
    requestId: string;
    reference: string;
    matchRemainingMs: number | null;
  } | null;
  slots: AmsSlot[];
  external: SpoolDetails | null;
}
