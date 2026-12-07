declare module "qrcode-terminal" {
  interface QRCodeTerminalOptions {
    small?: boolean;
  }
  const qrcodeTerminal: {
    generate(text: string, opts?: QRCodeTerminalOptions, cb?: (qrcode: string) => void): void;
    setErrorLevel(level: "L" | "M" | "Q" | "H"): void;
  };
  export default qrcodeTerminal;
}
