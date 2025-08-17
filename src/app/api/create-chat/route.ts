import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { chats } from "@/lib/db/schema";
import { loadS3IntoPinecone } from "@/lib/pinecone";
import { getS3Url } from "@/lib/s3";
import { auth } from "@clerk/nextjs/server";

export async function POST(req: Request) {
  try {
    const { userId } = await auth();
    
    if (!userId) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { file_key, file_name } = await req.json();

    if (!file_key || !file_name) {
      return NextResponse.json(
        { error: "Missing file_key or file_name" },
        { status: 400 }
      );
    }

    console.log(`Starting ingestion for file: ${file_key} (${file_name})`);

    // Check environment variables
    if (!process.env.PINECONE_API_KEY) {
      console.error("PINECONE_API_KEY is not set");
      return NextResponse.json(
        { error: "Pinecone configuration missing" },
        { status: 500 }
      );
    }

    if (!process.env.PINECONE_INDEX_NAME) {
      console.error("PINECONE_INDEX_NAME is not set");
      return NextResponse.json(
        { error: "Pinecone index configuration missing" },
        { status: 500 }
      );
    }

    if (!process.env.PINECONE_INDEX_HOST) {
      console.error("PINECONE_INDEX_HOST is not set");
      return NextResponse.json(
        { error: "Pinecone host configuration missing" },
        { status: 500 }
      );
    }

    // Ingest PDF into Pinecone (new upsertRecords flow)
    try {
      await loadS3IntoPinecone(file_key);
      console.log("Successfully loaded PDF into Pinecone");
    } catch (pineconeError) {
      console.error("Error loading PDF into Pinecone:", pineconeError);
      return NextResponse.json(
        { error: "Failed to process PDF", details: pineconeError instanceof Error ? pineconeError.message : "Unknown error" },
        { status: 500 }
      );
    }

    // Store chat metadata in DB
    try {
      const [chat] = await db
        .insert(chats)
        .values({
          fileKey: file_key,
          pdfName: file_name,
          pdfUrl: getS3Url(file_key),
          userId,
        })
        .returning({
          insertedId: chats.id,
        });

      console.log(`Chat created with ID: ${chat.insertedId}`);

      return NextResponse.json(
        {
          chat_id: chat.insertedId,
        },
        { status: 200 }
      );
    } catch (dbError) {
      console.error("Error creating chat in database:", dbError);
      return NextResponse.json(
        { error: "Failed to create chat in database", details: dbError instanceof Error ? dbError.message : "Unknown error" },
        { status: 500 }
      );
    }

  } catch (error) {
    console.error("Error in /api/create-chat:", error);
    return NextResponse.json(
      { 
        error: "Internal server error",
        details: error instanceof Error ? error.message : "Unknown error"
      },
      { status: 500 }
    );
  }
}

export async function GET() {
  return NextResponse.json({ 
    message: "Chat API is working!", 
    timestamp: new Date().toISOString(),
  });
}
