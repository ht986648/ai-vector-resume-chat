import { Pinecone } from "@pinecone-database/pinecone";
import { downloadFromS3 } from "./s3-server";
import { PDFLoader } from "@langchain/community/document_loaders/fs/pdf";
import md5 from "md5";
import {
  Document,
  RecursiveCharacterTextSplitter,
} from "@pinecone-database/doc-splitter";
import { convertToAscii } from "./utils";
import { getEmbeddings } from "./embeddings";
import fs from "fs";

const PINECONE_API_KEY = process.env.PINECONE_API_KEY!;
const PINECONE_INDEX_NAME = process.env.PINECONE_INDEX_NAME!; // e.g., "chatpdf"
const PINECONE_INDEX_HOST = process.env.PINECONE_INDEX_HOST!; // e.g., "your-index-YOUR_REGION.svc.YOUR_ENVIRONMENT.pinecone.io"

type PDFPage = {
  pageContent: string;
  metadata: {
    loc: { pageNumber: number };
  };
};

export async function loadS3IntoPinecone(fileKey: string) {
  try {
    console.log("Downloading PDF from S3...");
    const fileName = await downloadFromS3(fileKey);
    if (!fileName) {
      throw new Error("Could not download file from S3.");
    }

    // Check if file exists and has content
    if (!fs.existsSync(fileName)) {
      throw new Error("Downloaded file does not exist.");
    }

    const fileStats = fs.statSync(fileName);
    console.log(`File size: ${fileStats.size} bytes`);

    if (fileStats.size === 0) {
      throw new Error("Downloaded file is empty.");
    }

    console.log("Loading PDF into memory: " + fileName);
    
    // Try different PDFLoader configurations
    let pages: PDFPage[] = [];
    
    try {
      // First try with default configuration
      const loader = new PDFLoader(fileName);
      pages = (await loader.load()) as PDFPage[];
      console.log(`Loaded ${pages.length} pages with default configuration`);
    } catch (error) {
      console.log("Default PDFLoader failed, trying with splitPages: false");
      try {
        // Try without page splitting
        const loader = new PDFLoader(fileName, { splitPages: false });
        pages = (await loader.load()) as PDFPage[];
        console.log(`Loaded ${pages.length} pages with splitPages: false`);
      } catch (secondError) {
        console.log("splitPages: false failed, trying with different options");
        try {
          // Try with different options
          const loader = new PDFLoader(fileName, { 
            splitPages: true,
            pdfjs: () => import('pdfjs-dist')
          });
          pages = (await loader.load()) as PDFPage[];
          console.log(`Loaded ${pages.length} pages with pdfjs import`);
        } catch (thirdError) {
          console.error("All PDFLoader attempts failed:", { error, secondError, thirdError });
          throw new Error("Failed to load PDF with any configuration");
        }
      }
    }

    if (!pages || pages.length === 0) {
      throw new Error("No pages found in PDF after all loading attempts.");
    }

    console.log(`Found ${pages.length} pages in PDF`);

    console.log("Splitting PDF into documents...");
    const documents = await Promise.all(pages.map(prepareDocument));
    const flatDocs = documents.flat();

    if (!flatDocs || flatDocs.length === 0) {
      throw new Error("No documents created after splitting.");
    }

    console.log(`Created ${flatDocs.length} document chunks`);

    // 4. Generate embeddings and build vector records
    const records = await Promise.all(
      flatDocs.map(async (doc) => {
        try {
          const embeddings = await getEmbeddings(doc.pageContent);
          return {
            id: md5(doc.pageContent),
            values: embeddings,
            metadata: {
              pageNumber: (doc.metadata.loc as { pageNumber: number }).pageNumber,
              originalText: String(doc.metadata.text),
              category: "document"
            }
          };
        } catch (error) {
          console.error("Error generating embeddings for document:", error);
          return null;
        }
      })
    );

    // Filter out null records
    const validRecords = records.filter(record => record !== null);

    if (validRecords.length === 0) {
      throw new Error("No valid records created after embedding generation.");
    }

    console.log(`Generated ${validRecords.length} valid records`);

    // 5. Upload to Pinecone
    const client = new Pinecone({ apiKey: PINECONE_API_KEY });
    const index = client.index(PINECONE_INDEX_NAME, PINECONE_INDEX_HOST);
    const namespace = index.namespace(convertToAscii(fileKey));

    console.log("Inserting vectors into Pinecone", validRecords.length, "records");
    await namespace.upsert(validRecords);

    // Clean up the temporary file
    try {
      if (fs.existsSync(fileName)) {
        fs.unlinkSync(fileName);
        console.log("Cleaned up temporary file:", fileName);
      }
    } catch (cleanupError) {
      console.warn("Failed to clean up temporary file:", cleanupError);
    }

    return documents[0]; // optional: return first page for confirmation
  } catch (error) {
    console.error("Error in loadS3IntoPinecone:", error);
    throw error;
  }
}

export const truncateStringByBytes = (str: string, bytes: number) => {
  const enc = new TextEncoder();
  return new TextDecoder("utf-8").decode(enc.encode(str).slice(0, bytes));
};

async function prepareDocument(page: PDFPage) {
  try {
    const { pageContent: origPageContent, metadata } = page;
    let pageContent = origPageContent;
    pageContent = pageContent.replace(/\n/g, "");

    if (!pageContent || pageContent.trim().length === 0) {
      console.warn("Empty page content found");
      return [];
    }

    const splitter = new RecursiveCharacterTextSplitter();
    const docs = await splitter.splitDocuments([
      new Document({
        pageContent,
        metadata: {
          pageNumber: metadata.loc.pageNumber,
          text: truncateStringByBytes(pageContent, 36000),
        },
      }),
    ]);
    return docs;
  } catch (error) {
    console.error("Error preparing document:", error);
    return [];
  }
}
