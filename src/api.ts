export async function api<T>(url:string, init?:RequestInit):Promise<T>{
  const response=await fetch(url,{headers:{'Content-Type':'application/json',...(init?.headers||{})},...init})
  if(!response.ok){ const body=await response.json().catch(()=>({})); throw new Error(body.error||`HTTP ${response.status}`) }
  return response.json()
}
