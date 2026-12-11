export const idValid=(x)=>typeof x==='string'&&/^[a-f0-9]{32}$/.test(x);
export const route=(id)=>idValid(id)?'/?message='+id:'/';
export const matching=(data,binding)=>Boolean(binding?.enabled&&idValid(binding.deviceId)&&data?.kind==='partner_chat'&&data.deviceId===binding.deviceId&&idValid(data.messageId));
export const genericTitle='推しから、ひとこと。';
export const genericBody='チャットを開く';
