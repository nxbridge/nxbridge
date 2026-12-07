export const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));


export function displayTimestamp<T>(value:T):T|string{
  const date=value instanceof Date?value:typeof value==='number'||typeof value==='string'?new Date(value):undefined;

  return date&&!Number.isNaN(date.getTime())?date.toISOString().replace(/\.\d{3}Z$/,'Z'):value;
}
