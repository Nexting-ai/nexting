declare module "qrcode-terminal" {
  const qr: {
    generate(content: string, options: { small: boolean }, done: (text: string) => void): void;
  };
  export default qr;
}
