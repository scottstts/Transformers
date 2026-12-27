import * as THREE from 'three/webgpu';
import { attribute, uniform, float, vec2, vec3, abs, exp, fract, fwidth, length, max, min, smoothstep } from 'three/tsl';
import { sandGrain, sandImprintMaterial } from './sand-imprint.ts';
import type { DesertTerrain } from './terrain.ts';

/**
 * Footprints pressed into the sand by a heavy walker: one decal per footfall
 * in a ring. The print is a rounded sole-shaped depression with a lip of
 * displaced sand and a transverse-bar tread, shaped from the sole's measured
 * outline (centre, heading, length, width) and shaded like the tyre tracks.
 */
const CAPACITY = 240; // > LIFE of running footfalls, so prints fade before the ring reuses them
const RIM = 0.14; // m of decal beyond the sole for the displaced lip
const LIFT = 0.009; // m above the ground (tracks sit at 0.008)
const LIFE = 90; // s
const DEPTH = 0.045; // m, a multi-tonne foot
const LIP = 0.014; // m
const TREAD = 0.008; // m
const BAR_PITCH = 0.11; // m between tread bars
const CORNER = 0.09; // m sole corner radius

export class Footprints {

	readonly mesh: THREE.Mesh;
	private readonly position: THREE.BufferAttribute;
	private readonly print: THREE.BufferAttribute;
	private readonly frame: THREE.BufferAttribute;
	private readonly time = uniform( 0 );
	private written = 0;

	/** Prints stamped so far (tests). */
	get stamped(): number {

		return this.written;

	}

	constructor( scene: THREE.Scene, terrain: DesertTerrain ) {

		const geometry = new THREE.BufferGeometry();
		this.position = new THREE.BufferAttribute( new Float32Array( CAPACITY * 4 * 3 ), 3 );
		this.print = new THREE.BufferAttribute( new Float32Array( CAPACITY * 4 * 4 ), 4 ); // along (m), across (m), birth, depth scale
		this.frame = new THREE.BufferAttribute( new Float32Array( CAPACITY * 4 * 4 ), 4 ); // heading xz, half length, half width
		for ( const a of [ this.position, this.print, this.frame ] ) a.setUsage( THREE.DynamicDrawUsage );
		geometry.setAttribute( 'position', this.position );
		geometry.setAttribute( 'print', this.print );
		geometry.setAttribute( 'frame', this.frame );
		const index = new Uint16Array( CAPACITY * 6 );
		for ( let q = 0; q < CAPACITY; q ++ ) {

			const v = q * 4, o = q * 6;
			index[ o ] = v; index[ o + 1 ] = v + 2; index[ o + 2 ] = v + 1;
			index[ o + 3 ] = v + 1; index[ o + 4 ] = v + 2; index[ o + 5 ] = v + 3;

		}
		geometry.setIndex( new THREE.BufferAttribute( index, 1 ) );
		geometry.setDrawRange( 0, 0 );
		this.mesh = new THREE.Mesh( geometry, this.material( terrain ) );
		this.mesh.frustumCulled = false;
		this.mesh.receiveShadow = true;
		this.mesh.renderOrder = 1;
		this.mesh.visible = false;
		scene.add( this.mesh );

	}

	/** Stamp a sole centred at `center` (ground), heading `forward` (unit, xz), with its length and width (m). */
	stamp( center: THREE.Vector3, forward: THREE.Vector3, length: number, width: number, strength: number ): void {

		const q = this.written % CAPACITY;
		const fx = forward.x, fz = forward.z;
		const cx = center.x, cz = center.z;
		const hl = length * 0.5, hw = width * 0.5;
		const el = hl + RIM, ew = hw + RIM;
		const P = this.position.array as Float32Array, T = this.print.array as Float32Array, F = this.frame.array as Float32Array;
		const tNow = this.time.value;
		const base = q * 4;
		let p = base * 3, t = base * 4;
		// corners: (along, across) in metres; across = (-fz, fx)
		const fxEl = fx * el, fzEl = fz * el, fxEw = fx * ew, fzEw = fz * ew;

		P[ p ] = cx - fxEl - fzEw; P[ p + 1 ] = LIFT; P[ p + 2 ] = cz - fzEl + fxEw;
		T[ t ] = - el; T[ t + 1 ] = ew; T[ t + 2 ] = tNow; T[ t + 3 ] = strength;
		F[ t ] = fx; F[ t + 1 ] = fz; F[ t + 2 ] = hl; F[ t + 3 ] = hw;

		p += 3; t += 4;
		P[ p ] = cx - fxEl + fzEw; P[ p + 1 ] = LIFT; P[ p + 2 ] = cz - fzEl - fxEw;
		T[ t ] = - el; T[ t + 1 ] = - ew; T[ t + 2 ] = tNow; T[ t + 3 ] = strength;
		F[ t ] = fx; F[ t + 1 ] = fz; F[ t + 2 ] = hl; F[ t + 3 ] = hw;

		p += 3; t += 4;
		P[ p ] = cx + fxEl - fzEw; P[ p + 1 ] = LIFT; P[ p + 2 ] = cz + fzEl + fxEw;
		T[ t ] = el; T[ t + 1 ] = ew; T[ t + 2 ] = tNow; T[ t + 3 ] = strength;
		F[ t ] = fx; F[ t + 1 ] = fz; F[ t + 2 ] = hl; F[ t + 3 ] = hw;

		p += 3; t += 4;
		P[ p ] = cx + fxEl + fzEw; P[ p + 1 ] = LIFT; P[ p + 2 ] = cz + fzEl - fxEw;
		T[ t ] = el; T[ t + 1 ] = - ew; T[ t + 2 ] = tNow; T[ t + 3 ] = strength;
		F[ t ] = fx; F[ t + 1 ] = fz; F[ t + 2 ] = hl; F[ t + 3 ] = hw;

		this.position.addUpdateRange( base * 3, 12 );
		this.position.needsUpdate = true;
		this.print.addUpdateRange( base * 4, 16 );
		this.print.needsUpdate = true;
		this.frame.addUpdateRange( base * 4, 16 );
		this.frame.needsUpdate = true;
		this.written ++;
		if ( this.written <= CAPACITY ) this.mesh.geometry.setDrawRange( 0, this.written * 6 );
		this.mesh.visible = true;

	}

	warm( on: boolean ): void {

		const count = Math.min( this.written, CAPACITY );
		this.mesh.geometry.setDrawRange( 0, on && count === 0 ? 6 : count * 6 );
		this.mesh.visible = on || count > 0;

	}

	update( dt: number ): void {

		this.time.value += dt;

	}

	private material( terrain: DesertTerrain ): THREE.MeshStandardNodeMaterial {

		const pr = attribute( 'print', 'vec4' );
		const fr = attribute( 'frame', 'vec4' );
		const half = vec2( fr.z, fr.w );
		const grain = sandGrain();
		const crumble = grain.b.sub( 0.5 ).mul( 0.035 );
		const depthScale = grain.r.sub( 0.5 ).mul( 0.5 ).add( 1 ).mul( pr.w );
		const treadHeld = smoothstep( 0.25, 0.6, grain.g ).mul( float( 1 ).sub( smoothstep( 0.25, 0.7, fwidth( pr.x ).div( BAR_PITCH ) ) ) );

		// signed distance to the rounded sole outline (m): negative inside
		const outline = ( a, c ) => {

			const q = abs( vec2( a, c ) ).sub( half ).add( CORNER );
			return length( max( q, 0 ) ).add( min( max( q.x, q.y ), 0 ) ).sub( CORNER ).add( crumble );

		};
		const height = ( a, c ) => {

			const d = outline( a, c );
			const sole = float( 1 ).sub( smoothstep( - 0.05, 0.015, d ) );
			const lip = d.sub( 0.05 ).div( 0.05 );
			const rim = exp( lip.mul( lip ).negate() );
			// transverse bars: the sole's grooves leave ridges standing in the print
			const phase = fract( a.div( BAR_PITCH ) );
			const bar = smoothstep( 0.1, 0.22, phase ).mul( float( 1 ).sub( smoothstep( 0.5, 0.62, phase ) ) );
			const tread = bar.mul( float( 1 ).sub( smoothstep( - 0.08, - 0.03, d ) ) ).mul( treadHeld );
			return sole.mul( tread.mul( TREAD ).sub( DEPTH ) ).add( rim.mul( LIP ) ).mul( depthScale );

		};

		const d = outline( pr.x, pr.y );
		const age = this.time.sub( pr.z );
		return sandImprintMaterial( {
			height, x: pr.x, y: pr.y, dx: 0.006, dy: 0.006, metresX: 1, metresY: 1,
			axisX: vec3( fr.x, 0, fr.y ), axisY: vec3( fr.y.negate(), 0, fr.x ),
			pressed: float( 1 ).sub( smoothstep( - 0.04, 0.02, d ) ),
			depth: DEPTH,
			land: terrain.decal(),
			grain,
			opacity: float( 1 ).sub( smoothstep( RIM * 0.55, RIM * 0.95, d ) ).mul( float( 1 ).sub( smoothstep( LIFE * 0.6, LIFE, age ) ) ),
		} );

	}

}
