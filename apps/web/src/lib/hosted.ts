/** True only for the hosted build (`vite build --mode hosted`, which loads `.env.hosted`). */
export function isHosted(): boolean {
  return import.meta.env.VITE_HOSTED === 'true';
}
