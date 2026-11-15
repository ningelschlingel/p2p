export interface Logger {
  warn(message: string, ...details: unknown[]): void;
}
