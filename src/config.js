// Configuração pública do projeto Firebase (não é segredo: a segurança está nas regras).
export const firebaseConfig = {
  apiKey: "AIzaSyDat_WWM15o8S9aRLDs-ap0u8sO9ngSe9c",
  authDomain: "duoncompany.firebaseapp.com",
  projectId: "duoncompany",
  storageBucket: "duoncompany.firebasestorage.app",
  messagingSenderId: "274896013926",
  appId: "1:274896013926:web:54a0e60a45c44fa9f7bba7"
};
// E-mails das donas do sistema (veem tudo, inclusive o financeiro).
// Mantenha igual à lista OWNERS em firestore.rules e storage.rules.
export const OWNERS = ["duonmarketing.comercial@gmail.com", "duonmarketingcomercial@gmail.com"];
