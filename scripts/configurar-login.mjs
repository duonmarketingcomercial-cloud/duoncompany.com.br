// Garante que os endereços do sistema estão autorizados no login do Firebase.
import { GoogleAuth } from 'google-auth-library';
const PROJ = 'duoncompany';
const QUERO = ['localhost', 'duoncompany.firebaseapp.com', 'duoncompany.web.app', 'duoncompany.com.br', 'www.duoncompany.com.br'];
const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
const c = await auth.getClient();
const url = `https://identitytoolkit.googleapis.com/admin/v2/projects/${PROJ}/config`;
const atual = (await c.request({ url })).data;
const tem = atual.authorizedDomains || [];
console.log('Domínios autorizados antes:', tem.join(', ') || '(nenhum)');
console.log('Provedores: e-mail/senha =', !!(atual.signIn && atual.signIn.email && atual.signIn.email.enabled));
const novos = [...new Set([...tem, ...QUERO])];
if (novos.length !== tem.length) {
  const r = await c.request({ url: url + '?updateMask=authorizedDomains', method: 'PATCH', data: { authorizedDomains: novos } });
  console.log('Domínios autorizados agora:', (r.data.authorizedDomains || []).join(', '));
} else console.log('Nada a mudar.');
