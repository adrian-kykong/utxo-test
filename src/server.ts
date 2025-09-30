import Fastify, { FastifyInstance } from 'fastify';
import { Pool } from 'pg';
import { createHash } from 'crypto';

export async function buildServer():Promise<FastifyInstance> {
	const fastify = Fastify({ logger: false }); 
	fastify.get('/', async (request, reply) => {
		return reply.status(200).send( { hello: 'world' });
	});
	
	fastify.get("/balance/:address", async (request, reply) => {
		console.log(`/balance/${request.params.address}`);
		// Get balacne from DB
		const { rows } = await fastify.dbPool.query(
			"SELECT SUM(value) as amount FROM outputs WHERE address=$1 AND txid is NULL;",
			[request.params.address]);
		console.log(`Result ${JSON.stringify(rows)}`);
		return reply.status(200).send({
			address: request.params.address,
			balance: rows[0].amount == null ? 0 : rows[0].amount
		});
	});
	
	fastify.post("/blocks", async (request, reply) => {
		console.log("/blocks")
		let isVaild = true;
		const { id, height, transactions } = request.body;
		if (!id || !height || !transactions) {
			 return reply.status(400).send({ message: "Incorrect input" });
		}
		const { rows } = await fastify.dbPool.query("SELECT MAX(blocknumber) as currentblock FROM outputs;");
		const curBlock = rows[0].currentblock == null ? 0 : parseInt(rows[0].currentblock);
	
		// Validates height, otherwise returns 400 
		if ((height - curBlock) != 1) {
			isVaild = false;
			return reply.status(400).send({ message: "Incorrect block height" });
		}
	
		// Validates sum of inputs equals outputs, otherwise returns 400
		let validated:boolean = true;
		let txSha256 = height;
		for (let ii = 0; ii < transactions.length; ii ++) {
			const tx = transactions[ii];
			// Find input
			let inputSum = 0;
			txSha256 += tx.id;
			if (tx.inputs.length > 0) {
				// Find sum of input
				for (let ii=0; ii < tx.inputs.length; ii++) {
					// Find input value from DB
					const { txId, index } = tx.inputs[ii];
					const { rows }  = await fastify.dbPool.query("SELECT value FROM outputs where txhash=$1 AND index=$2;", [txId,index]);
					console.log(`inputs ${JSON.stringify(rows)}`);
					inputSum += rows[0].value;
				}
				// Find sum of output
				let outputSum = 0;
				tx.outputs.forEach( (output: any) => {
					outputSum += output.value;
				});
	
				// Fail if value not match
				if (outputSum != inputSum) {
					validated = false;
				}
				console.log(`Checks ${validated} - ${inputSum} -- ${outputSum}`);
		 }
		}
		if (!validated) {
			isVaild = false;
			return reply.status(400).send({ message: "Incorrect block info"});
		}
	
		// Validates block id, otherwise returns 400
		const hash = createHash('sha256').update(txSha256).digest("hex");
		console.log(`Computed block hash ${hash}`);
		if (id != hash) {
			isVaild = false;
			return reply.status(400).send({ message: "Incorrect block hash"});
		}
		if (isVaild) {
			try {
					console.log(`Hash ${JSON.stringify(transactions)}`);
					await fastify.dbPool.query("BEGIN");
					for (let ii = 0; ii < transactions.length; ii++) {
						const tx = transactions[ii];
						if (tx.inputs.length > 0) {
							for (let vin = 0; vin < tx.inputs.length; vin++) {
								const input = tx.inputs[vin];
								console.log(`Input ${JSON.stringify(input)} - ${vin}`);
								// Insert input
								await fastify.dbPool.query("UPDATE outputs SET txid=$1, vin=$2 WHERE txhash=$3 AND index=$4;", 
									[tx.id, vin, input.txId, input.index]);
								await fastify.dbPool.query("INSERT INTO inputs (blocknumber, blockhash, txhash, index, txid, vout) VALUES ($1, $2, $3, $4, $5, $6);",
									[height, id, tx.id, vin, input.txId, input.index]
								);
							}
						}
						// Find sum of output
						for (let vout = 0; vout < tx.outputs.length; vout++) {
							const output = tx.outputs[vout];
							console.log(`Output ${JSON.stringify(output)} - ${vout}`);
							await fastify.dbPool.query("INSERT INTO outputs (blocknumber, blockhash, txhash, index, value, address, txid, vin) VALUES ($1, $2, $3, $4, $5, $6, NULL, NULL);",
								[height, id, tx.id, vout, output.value, output.address]);
						}
					}
					await fastify.dbPool.query("COMMIT");
			} catch {
					await fastify.dbPool.query("BEGIN");
			}
			// Add to database
			return reply.status(200).send({ message: "Block processed"});
		}
	});
	
	fastify.post("/rollback", async (request, reply) => {
		console.log(`/rollback?height=${request.query.height}`);
		const { height } = request.query;
		const { rows } = await fastify.dbPool.query("SELECT MAX(blocknumber) as currentblock FROM outputs;");
	
		// Validater height, returns 400 if out of range
		const curBlock = rows[0].currentblock == null ? 0 : parseInt(rows[0].currentblock);
		if ((parseInt(height) - curBlock) > 200) {
			return reply.status(400).send({ message: "Rollback too far"});
		} else {
			try {
				let result; 
				console.log("Starting rollback ...");
	
				await fastify.dbPool.query("BEGIN");
				await fastify.dbPool.query("UPDATE outputs SET txid=NULL, vin=NULL WHERE outputs.txid IN (SELECT txhash FROM inputs WHERE blocknumber > $1 );", [height]);
				await fastify.dbPool.query("DELETE FROM inputs where blocknumber > $1;", [height]);
				await fastify.dbPool.query("DELETE FROM outputs where blocknumber > $1;", [height]);
				await fastify.dbPool.query("COMMIT");
	
				console.log("Rollback complete");
				return reply.status(200).send({ message: "Block rollback completed" });
			} catch(err) {
				console.log(`Rollback error ${err}`);
				await fastify.dbPool.query("ROLLBACK");
				return {}
			}
		}
	});

	await bootstrap(fastify);
	return fastify;
}

export async function bootstrap(fastify) {
	console.log('Bootstrapping...');
	const databaseUrl = process.env.DATABASE_URL;
	if (!databaseUrl) {
		throw new Error('DATABASE_URL is required');
	}

	const pool = await new Pool({
		connectionString: databaseUrl
	});
	await createTables(pool);
	await fastify.decorate("dbPool", pool);
	return
}


async function createTables(pool: Pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT NOT NULL
    );
  `);

  // Create balance table
  await pool.query(`
    CREATE TABLE IF NOT EXISTS inputs (
      blocknumber INTEGER NOT NULL,
      blockhash TEXT NOT NULL,
      txhash TEXT NOT NULL,
      index INTEGER NOT NULL,
      PRIMARY KEY (txHash, index),
      txid TEXT NOT NULL,
      vout INTEGER NOT NULL
    );
  `);
  // Create transaction table
  await pool.query(`
    CREATE TABLE IF NOT EXISTS outputs (
      blocknumber INTEGER NOT NULL,
      blockhash TEXT NOT NULL,
      txhash TEXT NOT NULL,
      index INTEGER NOT NULL,
      PRIMARY KEY (txHash, index),
      value BIGINT NOT NULL,
      address TEXT NOT NULL,
      txid TEXT,
      vin INTEGER
    );
  `);
	return
}