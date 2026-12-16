// Fills the two placeholders of sw.template.js. Kept free of Node APIs so tests can use it directly.
export function renderServiceWorker(template: string, buildId: string, precache: readonly string[]): string {
  if (!template.includes("'__BUILD_ID__'") || !template.includes("'__PRECACHE__'")) {
    throw new Error('sw.template.js is missing a placeholder')
  }
  return template.replace("'__BUILD_ID__'", () => JSON.stringify(buildId)).replace("'__PRECACHE__'", () => JSON.stringify(precache))
}

/** Public URL paths of the shell: everything except the worker itself and sourcemaps; index.html is also served as "/". */
export function shellFiles(distRelativeFiles: readonly string[]): string[] {
  return distRelativeFiles
    .filter((f) => f !== 'sw.js' && !f.endsWith('.map'))
    .map((f) => '/' + f.replace(/\\/g, '/'))
    .sort()
}
