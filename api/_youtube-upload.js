export const uploadScope = 'https://www.googleapis.com/auth/youtube.upload';
export const chunkSize = 1024 * 1024;
export function fail(message, status = 400) {
  throw Object.assign(new Error(message), {status, safeForArtist:true});
}
export function metadata(input, now = Date.now()) {
  const {title, description, audience, visibility, due, size, mime} = input;
  if (typeof title !== 'string' || !title.trim() || title.length > 100 || /[<>]/.test(title)) fail('Enter a video title up to 100 characters without angle brackets.');
  if (typeof description !== 'string' || Buffer.byteLength(description) > 5000 || /[<>]/.test(description)) fail('Shorten the description or remove angle brackets.');
  if (typeof audience !== 'boolean') fail('Choose the audience for this video.');
  if (!['private','unlisted','public','scheduled'].includes(visibility)) fail('Choose a visibility.');
  if (!Number.isSafeInteger(size) || size < 1 || !/^video\/(mp4|quicktime|webm)$/.test(mime)) fail('Select an MP4, MOV or WebM video.');
  const status = {privacyStatus:visibility === 'scheduled' ? 'private' : visibility,selfDeclaredMadeForKids:audience};
  if (input.ai === true) status.containsSyntheticMedia = true;   // YouTube's altered or synthetic content disclosure
  if (visibility === 'scheduled') {
    if (!Number.isFinite(Date.parse(due)) || Date.parse(due) <= now) fail('Choose a future release time.');
    status.publishAt = new Date(due).toISOString();
  }
  return {snippet:{title:title.trim(),description,categoryId:'10'},status};
}
export function rangeFor(data, offset, total) {
  if (typeof data !== 'string' || data.length > Math.ceil(chunkSize/3)*4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) fail('Invalid video chunk.');
  const bytes = Buffer.from(data,'base64');
  if (!Number.isSafeInteger(offset) || offset < 0 || offset % 262144 || !bytes.length || bytes.length > chunkSize || offset+bytes.length > total || (offset+bytes.length < total && bytes.length % 262144)) fail('Invalid upload offset.');
  return {bytes,range:'bytes '+offset+'-'+(offset+bytes.length-1)+'/'+total};
}
export function nextByte(range) {
  if (!range) return 0;
  const match = /^bytes=0-(\d+)$/.exec(range);
  if (!match) fail('YouTube returned an unknown upload position.',502);
  return Number(match[1])+1;
}
