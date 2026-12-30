/** Save text as a file through the browser. Nothing is uploaded: the text never leaves the page. */
export function downloadText(filename: string, text: string, type = 'text/markdown'): void {
  const url = URL.createObjectURL(new Blob([text], { type: `${type};charset=utf-8` }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Some browsers start fetching the address a moment after the click, so it is kept for a while.
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
