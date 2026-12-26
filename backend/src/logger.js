// One JSON object per line. Callers pass identifiers, counts and error classes only:
// questions, medication names and credentials must not reach the process log.
export function createLogger(write = line => process.stdout.write(line + "\n")) {
  const log = (level, event, fields = {}) =>
    write(JSON.stringify({ at: new Date().toISOString(), level, event, ...fields }));
  return {
    info: (event, fields) => log("info", event, fields),
    warn: (event, fields) => log("warn", event, fields),
    error: (event, fields) => log("error", event, fields)
  };
}

export const silentLogger = { info() {}, warn() {}, error() {} };
