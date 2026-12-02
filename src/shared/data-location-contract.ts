export type DataLocationSettings = {
  path: string;
  dataPath: string;
  defaultPath: string;
  pendingPath: string | null;
  error: string | null;
  canChange: boolean;
  reason: string | null;
};

export type DataLocationBridge = {
  get(): Promise<DataLocationSettings>;
  set(path: string): Promise<DataLocationSettings>;
  cancel(): Promise<DataLocationSettings>;
  restart(): Promise<void>;
};
