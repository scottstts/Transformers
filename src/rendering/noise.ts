import * as THREE from 'three/webgpu';
import { texture } from 'three/tsl';

function bakeNoise( size = 256 ) {

	const data = new Uint8Array( size * size * 4 );
	let seed = 1337;
	const rnd = () => ( ( seed = ( seed * 16807 ) % 2147483647 ) / 2147483647 );
	const lattice = ( n ) => {

		const g = new Float32Array( n * n );
		for ( let i = 0; i < g.length; i ++ ) g[ i ] = rnd();
		return g;

	};

	const specs: Array<[number, number]> = [ [ 4, 5 ], [ 16, 4 ], [ 64, 2 ], [ 8, 4 ] ];
	const channels = specs.map( ( [ base, oct ] ) => {

		const grids: Float32Array[] = [];
		let tot = 0, amp = 0.5;
		for ( let o = 0; o < oct; o ++ ) {

			grids.push( lattice( base << o ) );
			tot += amp;
			amp *= 0.5;

		}

		return { base, oct, grids, invTot: 1 / tot };

	} );

	const invSize = 1 / size;
	// Evaluate each channel row-by-row so y-axis lattice indices and weights stay hoisted across the row.
	for ( let c = 0; c < 4; c ++ ) {

		const { base, oct, grids, invTot } = channels[ c ];
		const row = new Float64Array( size );
		for ( let y = 0; y < size; y ++ ) {

			const v = y * invSize;
			row.fill( 0 );
			let amp = 0.5;
			for ( let o = 0; o < oct; o ++ ) {

				const n = base << o;
				const mask = n - 1;
				const g = grids[ o ];
				const vy = v * n;
				const yi = Math.floor( vy );
				const fy = vy - yi;
				const sy = fy * fy * ( 3 - 2 * fy );
				const row0 = ( yi & mask ) * n;
				const row1 = ( ( yi + 1 ) & mask ) * n;
				const xScale = invSize * n;
				for ( let x = 0; x < size; x ++ ) {

					const vx = x * xScale;
					const xi = Math.floor( vx );
					const fx = vx - xi;
					const sx = fx * fx * ( 3 - 2 * fx );
					const x0 = xi & mask;
					const x1 = ( xi + 1 ) & mask;
					const a = g[ row0 + x0 ], b = g[ row0 + x1 ];
					const d0 = g[ row1 + x0 ], d1 = g[ row1 + x1 ];
					row[ x ] += ( a + ( b - a ) * sx + ( d0 - a ) * sy + ( a - b - d0 + d1 ) * sx * sy ) * amp;

				}

				amp *= 0.5;

			}

			const baseIdx = y * size * 4 + c;
			for ( let x = 0; x < size; x ++ ) {

				const val = ( row[ x ] * invTot - 0.5 ) * 1.9 + 0.5;
				data[ baseIdx + x * 4 ] = Math.max( 0, Math.min( 255, val * 255 ) );

			}

		}

	}

	const tex = new THREE.DataTexture( data, size, size, THREE.RGBAFormat );
	tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
	tex.magFilter = THREE.LinearFilter;
	tex.minFilter = THREE.LinearMipmapLinearFilter;
	tex.generateMipmaps = true;
	tex.anisotropy = 8;
	tex.needsUpdate = true;
	return tex;

}

export const NOISE = bakeNoise();
export const N = ( uvNode ) => texture( NOISE, uvNode );
