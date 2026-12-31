export interface ImageDB {
  id?: number;
  name: string;
  blob: Blob;
  order: number;
  playlistId?: number | null;
  createdAt?: number;
  updatedAt?: number;
  /** Empreinte SHA-256 du fichier, calculée au premier enregistrement du projet. Non indexée. */
  hash?: string;
}
