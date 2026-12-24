import { sha256 as incremental } from '@noble/hashes/sha2.js';
/** SHA-256 in bounded chunks, not one ArrayBuffer the size of a whole programme. */
export async function sha256(file: Blob): Promise<string> {
  const h=incremental.create(),reader=file.stream().getReader();
  try {for(;;){const {done,value}=await reader.read();if(done)break;h.update(value);}}
  finally{reader.releaseLock();}
  return Array.from(h.digest()).map(b=>b.toString(16).padStart(2,'0')).join('');
}
export function safeName(name: string): string {
  return name.normalize('NFKD').replace(/[^\w.-]+/g, '_').replace(/_+/g, '_').slice(-120) || 'upload';
}
