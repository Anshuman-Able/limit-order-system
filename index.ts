import { generateP256KeyPair } from "@turnkey/crypto";

const keyPair = generateP256KeyPair();
const publicKey = keyPair.publicKey; 
const privateKey = keyPair.privateKey; 


console.log("here is pub key---",publicKey);
console.log("here is priv key--",privateKey);
