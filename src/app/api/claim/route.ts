import { NextRequest, NextResponse } from 'next/server';
import { CREDITS_NOT_LIVE_NOTE, LAND_CHAIN_NAME, LAND_CONTRACT_ADDRESS } from '@/lib/land';

/**
 * Claim settlement is not live.
 *
 * The CognitionCreditDistributor contract does not exist yet, so there is no
 * server-side transaction to send and no on-chain proof to return. This route
 * therefore refuses every request with 503 instead of answering with a
 * simulated success. It may only return success once a real transaction hash
 * exists; until then no claim is created and no hash is fabricated.
 */

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  let walletAddress: string | null = null;

  try {
    const body = await request.json();
    if (body && typeof body.walletAddress === 'string') {
      walletAddress = body.walletAddress.trim();
    }
  } catch {
    // A malformed body does not change the answer: nothing is live to claim.
  }

  return NextResponse.json(
    {
      status: 'not_live',
      settled: false,
      txHash: null,
      walletAddress,
      message:
        'Claims are not open yet. No transaction was sent and no credits were allocated. Eligibility reads LAND on ' +
        LAND_CHAIN_NAME +
        ' (' +
        LAND_CONTRACT_ADDRESS +
        ') today; claiming opens when the CognitionCreditDistributor contract is deployed.',
      creditAllocationNote: CREDITS_NOT_LIVE_NOTE,
    },
    { status: 503 },
  );
}
