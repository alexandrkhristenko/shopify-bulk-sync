/**
 * React 18 writes `false` to a web component as the attribute "false", and the
 * component reads any value of the attribute as true. Leaving it out turns it off.
 */
export const on = (value: boolean) => value || undefined;
