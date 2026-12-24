/** Text-only brand-safe artwork for approved editorial content; no synthetic guest portraits. */
export interface QuoteCard {
  ref_key:string;quote:string;speaker:string;source_title:string;source_show:string|null;source_brand:string|null;
  start_ms:number|null;end_ms:number|null;aired_on:string|null;
}
export function xml(s:string):string {
  return s.replace(/[&<>"']/g,x=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[x]!)).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g,'');
}
export function wrap(s:string,max:number):string[] {
  const lines:string[]=[];let line='';
  for(const word of s.trim().split(/\s+/)){
    if(line && [...line+' '+word].length>max){lines.push(line);line='';}
    if([...word].length>max){if(line){lines.push(line);line='';}const chars=[...word];while(chars.length>max)lines.push(chars.splice(0,max).join(''));line=chars.join('');}
    else line=line?line+' '+word:word;
  }
  if(line)lines.push(line);return lines;
}
const stamp=(ms:number|null)=>{if(ms===null)return "Untimed";const s=Math.floor(ms/1000);return [Math.floor(s/3600),Math.floor(s/60)%60,s%60].map(n=>String(n).padStart(2,"0")).join(":");};
function label(s:string,x:number,y:number,size:number,fill:string,weight=400){return `<text x="${x}" y="${y}" fill="${fill}" font-family="Arial, sans-serif" font-size="${size}" font-weight="${weight}">${xml(s)}</text>`;}
function textBlock(s:string,x:number,y:number,width:number,maxLines:number,maxSize:number,fill:string){
  let size=maxSize;
  let lines=wrap(s,Math.floor(width/(size*.64)));
  while(lines.length>maxLines&&size>20){size-=2;lines=wrap(s,Math.floor(width/(size*.64)));}
  if(lines.length>maxLines)throw new Error('Approved copy is too long for this artwork; shorten and reapprove the brief.');
  return lines.map((line,i)=>label(line,x,y+i*Math.round(size*1.2),size,fill,700)).join('');
}
export function quoteCardSvg(card:QuoteCard,brand:string,show:string):string {
  const footer=[card.source_brand,card.source_show||card.source_title,card.aired_on,stamp(card.start_ms)].filter(Boolean).join(' · ');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1080" viewBox="0 0 1080 1080"><rect width="1080" height="1080" fill="#10202b"/><rect width="1080" height="20" fill="#34b3a0"/>${textBlock(brand+' · '+show,70,100,940,2,32,'#b9e2df')}${label('“',68,280,150,'#34b3a0',700)}${textBlock('“'+card.quote+'”',70,350,940,7,66,'#ffffff')}${textBlock(card.speaker,70,890,940,2,36,'#b9e2df')}${textBlock(footer,70,1000,940,2,23,'#d6e3ea')}</svg>`;
}
export function thumbnailSvg(headline:string,brand:string,show:string):string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720"><rect width="1280" height="720" fill="#10202b"/><rect width="30" height="720" fill="#34b3a0"/>${textBlock(brand+' · '+show,85,100,1120,2,36,'#b9e2df')}${textBlock(headline,85,255,1110,5,76,'#ffffff')}${label('EDITORIAL',85,655,24,'#b9e2df',700)}</svg>`;
}
