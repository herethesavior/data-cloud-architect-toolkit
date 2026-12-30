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
  // Revoked on the next turn so the download has started.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
