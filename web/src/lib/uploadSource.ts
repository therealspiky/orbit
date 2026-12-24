import { Upload } from 'tus-js-client';
import { supabase } from './supabase';
export const RESUMABLE_CHUNK=6*1024*1024;
export function resumableEndpoint(projectUrl:string):string{
 const u=new URL(projectUrl);
 if(u.hostname.endsWith('.supabase.co')&&!u.hostname.includes('.storage.'))u.hostname=u.hostname.replace('.supabase.co','.storage.supabase.co');
 return new URL('/storage/v1/upload/resumable',u).toString();
}
const receiptKey=(user:string,path:string)=>'orbit.upload.receipt:'+user+':'+path;
/** Immutable upload; retry only the exact bytes for the same source and user. */
export async function uploadSource(blob:Blob,path:string,checksum:string,onProgress?:(done:number,total:number)=>void){
 const {data:{session}}=await supabase.auth.getSession();
 if(!session)throw new Error('Sign in before uploading');
 const key=receiptKey(session.user.id,path);
 let receipt:string|null=null;try{receipt=localStorage.getItem(key)}catch{/* storage disabled */}
 // A previous attempt finished uploading but failed to attach. Only reuse
 // a receipt from this exact browser, user, path and fingerprint.
 if(receipt===checksum){
   const info=await supabase.storage.from('media').info(path);
   if(!info.error&&Number(info.data?.size)===blob.size){onProgress?.(blob.size,blob.size);return;}
 }
 if(blob.size<=RESUMABLE_CHUNK){
   const up=await supabase.storage.from('media').upload(path,blob,{contentType:blob.type||'application/octet-stream',upsert:false});
   if(up.error)throw new Error(up.error.message);
 }else{
   await new Promise<void>((resolve,reject)=>{
     const upload=new Upload(blob,{
       endpoint:resumableEndpoint(import.meta.env.VITE_SUPABASE_URL as string),
       retryDelays:[0,3000,5000,10000,20000],chunkSize:RESUMABLE_CHUNK,uploadDataDuringCreation:true,removeFingerprintOnSuccess:true,
       fingerprint:async()=>`orbit:${session.user.id}:${path}:${checksum}`,
       headers:{authorization:`Bearer ${session.access_token}`,'x-upsert':'false'},
       metadata:{bucketName:'media',objectName:path,contentType:blob.type||'application/octet-stream',cacheControl:'3600'},
       onBeforeRequest:async req=>{
         const {data:{session:current}}=await supabase.auth.getSession();
         if(!current||current.user.id!==session.user.id)throw new Error('Sign in again as the uploading user');
         req.setHeader('authorization',`Bearer ${current.access_token}`);
       },
       onProgress,onSuccess:()=>resolve(),onError:reject,
     });
     upload.findPreviousUploads().then(previous=>{
       if(previous.length)upload.resumeFromPreviousUpload(previous[0]);
       upload.start();
     }).catch(reject);
   });
 }
 try{localStorage.setItem(key,checksum)}catch{/* no persistent receipt */}
 onProgress?.(blob.size,blob.size);
}
