/** A direct HTTP request carries its admitted generation through provider I/O. */
export function assertModelGeneration(isCurrent?: () => boolean) {
  if (isCurrent && !isCurrent()) throw new Error('records_generation_changed');
}
