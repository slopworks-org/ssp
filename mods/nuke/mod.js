// Мод «Ядерный удар»: прилетает стратегический бомбардировщик с инверсионными следами,
// сбрасывает ядерную бомбу со свистом; ~15 с от подлёта до рассеивания гриба.
// Компактная пепельная воронка в центре, масштабный снос соседних кварталов,
// широкое пепелище с обломками, серая ядерная дымка и падающий вокруг игрока пепел.

export function activate( api ) {

	const THREE = api.THREE;
	const MAX_SCORCHES = 16;

	let state = null;
	const scorches = [];
	let fallout = null; // постоянная серая дымка и падающий вокруг игрока пепел

	const _v1 = new THREE.Vector3();
	const _v2 = new THREE.Vector3();
	const _q = new THREE.Quaternion();
	const _m = new THREE.Matrix4();
	const _s = new THREE.Vector3();
	const _down = new THREE.Vector3( 0, - 1, 0 );
	const _fwdZ = new THREE.Vector3( 0, 0, 1 );
	const _euler = new THREE.Euler();

	const _flashWarm = new THREE.Color( 0xffdd94 );
	const _flashWhite = new THREE.Color( 0xffffff );
	const _fogBlast = new THREE.Color( 0xd87a3e );
	const _hazeColor = new THREE.Color( 0x8d9198 );
	const _skyTopHaze = new THREE.Color( 0x5c616a );
	const _skyBotHaze = new THREE.Color( 0x6b6f76 );
	const _sunBlast = new THREE.Color( 0xffc078 );
	const _sunHaze = new THREE.Color( 0xc8ccd4 );
	const _hemiHaze = new THREE.Color( 0x9aa0aa );
	const _ashHot = new THREE.Color( 0xffa855 );
	const _ashCool = new THREE.Color( 0xb5b1ab );

	function disposeScorch( entry ) {

		for ( const g of entry.geometries ) g.dispose();
		for ( const m of entry.materials ) m.dispose();
		for ( const inst of entry.instanced ) inst.dispose();
		entry.group.parent?.remove( entry.group );

	}

	function clearScorches() {

		while ( scorches.length ) disposeScorch( scorches.pop() );

	}

	// Сохраняем исходную атмосферу мира один раз и создаём систему серой дымки и падающего пепла
	function ensureFallout( world ) {

		if ( fallout ) return fallout;

		const scene = api.raw?.scene || null;
		const fog = scene?.fog && scene.fog.color ? scene.fog : null;
		const origFog = fog ? { color: fog.color.clone(), near: fog.near, far: fog.far } : null;

		const skyObj = scene?.getObjectByName?.( 'sky' ) || null;
		const skyU = skyObj?.material?.uniforms || null;
		const origSky = skyU && skyU.top?.value && skyU.horizon?.value && skyU.bottom?.value
			? {
				top: skyU.top.value.clone(),
				horizon: skyU.horizon.value.clone(),
				bottom: skyU.bottom.value.clone(),
			}
			: null;

		const lights = [];
		if ( scene ) {

			for ( const ch of scene.children ) {

				if ( ch.isDirectionalLight || ch.isHemisphereLight ) {

					lights.push( {
						light: ch,
						isDir: !! ch.isDirectionalLight,
						origColor: ch.color.clone(),
						origIntensity: ch.intensity,
					} );

				}

			}

		}

		// Падающий вокруг игрока пепел: один лёгкий InstancedMesh (280 хлопьев) с бесшовным переносом в 3D-объёме
		const ASH_COUNT = 280;
		const BOX_XZ = 96;
		const BOX_Y = 54;
		const geo = new THREE.PlaneGeometry( 0.22, 0.16 );
		const mat = new THREE.MeshBasicMaterial( {
			color: 0xd0ccc5,
			transparent: true,
			opacity: 0,
			side: THREE.DoubleSide,
			depthWrite: false,
		} );
		const mesh = new THREE.InstancedMesh( geo, mat, ASH_COUNT );
		mesh.name = 'nuke-fallout-ash';
		mesh.frustumCulled = false;

		const pp = api.player.position;
		const flakes = [];
		for ( let i = 0; i < ASH_COUNT; i ++ ) {

			const ox = ( Math.random() - 0.5 ) * BOX_XZ;
			const oy = ( Math.random() - 0.5 ) * BOX_Y;
			const oz = ( Math.random() - 0.5 ) * BOX_XZ;
			const sc = 0.55 + Math.random() * 1.35;
			flakes.push( {
				x: pp.x + ox,
				y: pp.y + oy,
				z: pp.z + oz,
				vy: - ( 1.8 + Math.random() * 2.8 ),
				vx: 1.4 + Math.random() * 2.6,
				vz: ( Math.random() - 0.5 ) * 2.2,
				phase: Math.random() * 6.28,
				spin: ( Math.random() - 0.5 ) * 2.6,
				sc,
			} );
			_v2.set( pp.x + ox, pp.y + oy, pp.z + oz );
			_q.identity();
			_s.setScalar( sc );
			_m.compose( _v2, _q, _s );
			mesh.setMatrixAt( i, _m );

		}

		mesh.instanceMatrix.needsUpdate = true;
		world.group.add( mesh );

		fallout = {
			fog, origFog,
			skyU, origSky,
			lights,
			mesh, geo, mat, flakes,
			boxXZ: BOX_XZ,
			boxY: BOX_Y,
			haze: 0,       // 0..1 — постоянная серая дымка и интенсивность падающего пепла
			blastGlow: 0,  // 0..1 — временная оранжевая вспышка освещения и тумана при взрыве
			time: 0,
		};
		return fallout;

	}

	function applyAtmosphere() {

		if ( ! fallout ) return;
		const f = fallout;
		const hz = THREE.MathUtils.clamp( f.haze, 0, 1 );
		const bg = THREE.MathUtils.clamp( f.blastGlow, 0, 1 );

		if ( f.fog && f.origFog ) {

			f.fog.color.copy( f.origFog.color ).lerp( _hazeColor, hz * 0.88 ).lerp( _fogBlast, bg * 0.65 );
			if ( typeof f.origFog.near === 'number' && typeof f.origFog.far === 'number' ) {

				const targetNear = Math.min( f.origFog.near, 45 );
				const targetFar = Math.min( f.origFog.far, 920 );
				f.fog.near = THREE.MathUtils.lerp( f.origFog.near, targetNear, hz );
				f.fog.far = THREE.MathUtils.lerp( f.origFog.far, targetFar, hz );

			}

		}

		if ( f.skyU && f.origSky ) {

			f.skyU.top.value.copy( f.origSky.top ).lerp( _skyTopHaze, hz * 0.85 ).lerp( _fogBlast, bg * 0.35 );
			f.skyU.horizon.value.copy( f.origSky.horizon ).lerp( _hazeColor, hz * 0.90 ).lerp( _fogBlast, bg * 0.60 );
			f.skyU.bottom.value.copy( f.origSky.bottom ).lerp( _skyBotHaze, hz * 0.85 ).lerp( _fogBlast, bg * 0.45 );

		}

		// Плавная подсветка от взрыва и пасмурный оттенок через существующие источники света (0 перекомпиляций шейдеров!)
		for ( const l of f.lights ) {

			if ( l.isDir ) {

				l.light.color.copy( l.origColor ).lerp( _sunHaze, hz * 0.65 ).lerp( _sunBlast, bg * 0.85 );
				l.light.intensity = l.origIntensity * ( 1 - hz * 0.35 + bg * 1.15 );

			} else {

				l.light.color.copy( l.origColor ).lerp( _hemiHaze, hz * 0.65 ).lerp( _sunBlast, bg * 0.45 );
				l.light.intensity = l.origIntensity * ( 1 - hz * 0.20 + bg * 0.45 );

			}

		}

	}

	function clearFallout() {

		if ( ! fallout ) return;
		const f = fallout;
		fallout = null;

		if ( f.fog && f.origFog ) {

			f.fog.color.copy( f.origFog.color );
			if ( typeof f.origFog.near === 'number' ) f.fog.near = f.origFog.near;
			if ( typeof f.origFog.far === 'number' ) f.fog.far = f.origFog.far;

		}

		if ( f.skyU && f.origSky ) {

			f.skyU.top.value.copy( f.origSky.top );
			f.skyU.horizon.value.copy( f.origSky.horizon );
			f.skyU.bottom.value.copy( f.origSky.bottom );

		}

		for ( const l of f.lights ) {

			l.light.color.copy( l.origColor );
			l.light.intensity = l.origIntensity;

		}

		f.mesh.parent?.remove( f.mesh );
		f.mesh.dispose();
		f.geo.dispose();
		f.mat.dispose();

	}

	function disposeState() {

		if ( ! state ) return;
		const s = state;
		state = null;

		if ( s.audioStop ) {

			try { s.audioStop(); } catch { /* игнор */ }

		}

		if ( fallout ) {

			fallout.blastGlow = 0;
			applyAtmosphere();

		}

		if ( s.flashMesh ) {

			s.flashMesh.parent?.remove( s.flashMesh );

		}

		if ( ! s.aftermathDone ) {

			s.craterAshMat?.dispose();
			s.blanketMat?.dispose();

		}

		for ( const g of s.geometries ) g.dispose();
		for ( const m of s.materials ) m.dispose();
		for ( const inst of s.instanced ) inst.dispose();

		s.root.parent?.remove( s.root );

	}

	// Полярная сетка, повторяющая рельеф мира (для пепельного покрова и вала выброса)
	function buildPolarSurface( cx, cz, rings, seg, yFn, flipWinding ) {

		const cols = seg + 1;
		const pos = new Float32Array( rings.length * cols * 3 );
		const alpha = new Float32Array( rings.length * cols );
		const radial = new Float32Array( rings.length * cols );
		const indices = [];

		for ( let rIdx = 0; rIdx < rings.length; rIdx ++ ) {

			const ring = rings[ rIdx ];
			for ( let aIdx = 0; aIdx <= seg; aIdx ++ ) {

				const ang = ( aIdx / seg ) * Math.PI * 2;
				const x = Math.cos( ang ) * ring.r;
				const z = Math.sin( ang ) * ring.r;
				const idx = rIdx * cols + aIdx;
				pos[ idx * 3 ] = x;
				pos[ idx * 3 + 1 ] = yFn( cx + x, cz + z, ring, ang );
				pos[ idx * 3 + 2 ] = z;
				alpha[ idx ] = ring.a;
				radial[ idx ] = ring.t;

			}

		}

		for ( let rIdx = 0; rIdx < rings.length - 1; rIdx ++ ) {

			for ( let aIdx = 0; aIdx < seg; aIdx ++ ) {

				const a = rIdx * cols + aIdx;
				const b = a + 1;
				const c = ( rIdx + 1 ) * cols + aIdx;
				const d = c + 1;
				if ( flipWinding ) indices.push( a, c, b, b, c, d );
				else indices.push( a, b, c, b, d, c );

			}

		}

		const geo = new THREE.BufferGeometry();
		geo.setAttribute( 'position', new THREE.BufferAttribute( pos, 3 ) );
		geo.setAttribute( 'aAlpha', new THREE.BufferAttribute( alpha, 1 ) );
		geo.setAttribute( 'aRadial', new THREE.BufferAttribute( radial, 1 ) );
		geo.setIndex( indices );
		geo.computeVertexNormals();
		geo.computeBoundingSphere();
		return geo;

	}

	// 3D-модель стратегического бомбардировщика (нос по +Z, размах ~66 м)
	function buildBomber( geometries, materials ) {

		const g = new THREE.Group();

		const hullMat = new THREE.MeshLambertMaterial( { color: 0x4d5660, emissive: 0x0b0e12 } );
		const darkMat = new THREE.MeshLambertMaterial( { color: 0x2a3038 } );
		const glassMat = new THREE.MeshLambertMaterial( { color: 0x1a2c3d, emissive: 0x0c1e2e } );
		const exhaustMat = new THREE.MeshBasicMaterial( {
			color: 0xffaa44, transparent: true, opacity: 0.72,
			depthWrite: false, blending: THREE.AdditiveBlending,
		} );
		const trailMat = new THREE.MeshBasicMaterial( {
			color: 0xe6edf5, transparent: true, opacity: 0.34,
			side: THREE.DoubleSide, depthWrite: false,
		} );
		const redNavMat = new THREE.MeshBasicMaterial( { color: 0xff3b30 } );
		const greenNavMat = new THREE.MeshBasicMaterial( { color: 0x34c759 } );
		materials.push( hullMat, darkMat, glassMat, exhaustMat, trailMat, redNavMat, greenNavMat );

		const fPts = [
			new THREE.Vector2( 0.0, - 30 ),
			new THREE.Vector2( 0.9, - 27 ),
			new THREE.Vector2( 2.1, - 18 ),
			new THREE.Vector2( 2.8, - 6 ),
			new THREE.Vector2( 2.9, 10 ),
			new THREE.Vector2( 2.5, 20 ),
			new THREE.Vector2( 1.5, 26 ),
			new THREE.Vector2( 0.0, 29 ),
		];
		const fuseGeo = new THREE.LatheGeometry( fPts, 20 );
		fuseGeo.rotateX( Math.PI / 2 );
		geometries.push( fuseGeo );
		g.add( new THREE.Mesh( fuseGeo, hullMat ) );

		const canopyGeo = new THREE.SphereGeometry( 2.0, 14, 10, 0, Math.PI * 2, 0, Math.PI * 0.5 );
		canopyGeo.scale( 0.95, 0.55, 2.3 );
		const canopy = new THREE.Mesh( canopyGeo, glassMat );
		canopy.position.set( 0, 1.85, 19.5 );
		geometries.push( canopyGeo );
		g.add( canopy );

		const wingGeo = new THREE.BoxGeometry( 34, 0.9, 7.6 );
		const navGeo = new THREE.SphereGeometry( 0.55, 8, 6 );
		geometries.push( wingGeo, navGeo );
		for ( const side of [ - 1, 1 ] ) {

			const wing = new THREE.Mesh( wingGeo, hullMat );
			wing.position.set( side * 16.2, 0.7, - 1.8 );
			wing.rotation.y = side * 0.34;
			wing.rotation.z = side * - 0.04;
			g.add( wing );

			const nav = new THREE.Mesh( navGeo, side < 0 ? redNavMat : greenNavMat );
			nav.position.set( side * 32.5, 0.1, - 7.4 );
			g.add( nav );

		}

		const podGeo = new THREE.CylinderGeometry( 1.05, 0.9, 7.5, 14 );
		podGeo.rotateX( Math.PI / 2 );
		const pylonGeo = new THREE.BoxGeometry( 0.45, 2.2, 3.2 );
		const flameGeo = new THREE.ConeGeometry( 0.75, 4.8, 10, 1, true );
		flameGeo.rotateX( - Math.PI / 2 );
		const contrailGeo = new THREE.ConeGeometry( 3.2, 165, 10, 1, true );
		contrailGeo.rotateX( Math.PI / 2 );
		contrailGeo.translate( 0, 0, - 84 );
		geometries.push( podGeo, pylonGeo, flameGeo, contrailGeo );

		const engOffsets = [
			{ x: - 11.5, y: - 1.4, z: 1.0 },
			{ x: - 21.5, y: - 1.8, z: - 2.6 },
			{ x: 11.5, y: - 1.4, z: 1.0 },
			{ x: 21.5, y: - 1.8, z: - 2.6 },
		];
		for ( const eo of engOffsets ) {

			const pylon = new THREE.Mesh( pylonGeo, darkMat );
			pylon.position.set( eo.x, eo.y + 1.3, eo.z + 0.5 );
			g.add( pylon );

			const pod = new THREE.Mesh( podGeo, darkMat );
			pod.position.set( eo.x, eo.y, eo.z );
			g.add( pod );

			const flame = new THREE.Mesh( flameGeo, exhaustMat );
			flame.position.set( eo.x, eo.y, eo.z - 5.9 );
			g.add( flame );

			const contrail = new THREE.Mesh( contrailGeo, trailMat );
			contrail.position.set( eo.x, eo.y, eo.z - 5.0 );
			g.add( contrail );

		}

		const finGeo = new THREE.BoxGeometry( 0.7, 11.5, 6.2 );
		const fin = new THREE.Mesh( finGeo, hullMat );
		fin.position.set( 0, 6.2, - 23.5 );
		fin.rotation.x = - 0.32;
		geometries.push( finGeo );
		g.add( fin );

		const hStabGeo = new THREE.BoxGeometry( 19.5, 0.55, 4.2 );
		const hStab = new THREE.Mesh( hStabGeo, hullMat );
		hStab.position.set( 0, 1.4, - 24.5 );
		geometries.push( hStabGeo );
		g.add( hStab );

		const doorGeo = new THREE.BoxGeometry( 1.5, 0.25, 11.0 );
		geometries.push( doorGeo );
		const bayLeft = new THREE.Group();
		bayLeft.position.set( - 1.5, - 2.65, 1.5 );
		const doorL = new THREE.Mesh( doorGeo, darkMat );
		doorL.position.x = 0.75;
		bayLeft.add( doorL );
		g.add( bayLeft );

		const bayRight = new THREE.Group();
		bayRight.position.set( 1.5, - 2.65, 1.5 );
		const doorR = new THREE.Mesh( doorGeo, darkMat );
		doorR.position.x = - 0.75;
		bayRight.add( doorR );
		g.add( bayRight );

		return { group: g, bayLeft, bayRight, trailMat, exhaustMat };

	}

	// 3D-модель авиационной ядерной бомбы со стабилизаторами (нос по -Y)
	function buildBomb( geometries, materials ) {

		const g = new THREE.Group();

		const pts = [
			new THREE.Vector2( 0.0, - 7.8 ),
			new THREE.Vector2( 1.0, - 6.4 ),
			new THREE.Vector2( 1.9, - 4.0 ),
			new THREE.Vector2( 2.2, - 0.8 ),
			new THREE.Vector2( 2.1, 2.6 ),
			new THREE.Vector2( 1.45, 5.4 ),
			new THREE.Vector2( 0.85, 7.2 ),
			new THREE.Vector2( 0.0, 7.5 ),
		];
		const bodyGeo = new THREE.LatheGeometry( pts, 22 );
		const bodyMat = new THREE.MeshLambertMaterial( { color: 0x3a4338, emissive: 0x0f120d } );
		geometries.push( bodyGeo );
		materials.push( bodyMat );
		g.add( new THREE.Mesh( bodyGeo, bodyMat ) );

		const bandGeo = new THREE.CylinderGeometry( 2.24, 2.24, 1.35, 22, 1, true );
		const bandMat = new THREE.MeshBasicMaterial( { color: 0xf4c430, side: THREE.DoubleSide } );
		const band = new THREE.Mesh( bandGeo, bandMat );
		band.position.y = - 0.8;
		geometries.push( bandGeo );
		materials.push( bandMat );
		g.add( band );

		const noseGeo = new THREE.SphereGeometry( 0.85, 12, 10 );
		const noseMat = new THREE.MeshBasicMaterial( { color: 0xff9b35 } );
		const nose = new THREE.Mesh( noseGeo, noseMat );
		nose.position.y = - 7.1;
		geometries.push( noseGeo );
		materials.push( noseMat );
		g.add( nose );

		const finGeo = new THREE.BoxGeometry( 0.28, 3.8, 3.4 );
		const finMat = new THREE.MeshLambertMaterial( { color: 0x262a28 } );
		geometries.push( finGeo );
		materials.push( finMat );
		for ( let i = 0; i < 4; i ++ ) {

			const fin = new THREE.Mesh( finGeo, finMat );
			const a = ( i / 4 ) * Math.PI * 2;
			fin.position.set( Math.cos( a ) * 2.15, 5.4, Math.sin( a ) * 2.15 );
			fin.rotation.y = - a + Math.PI / 2;
			g.add( fin );

		}

		const tailRingGeo = new THREE.TorusGeometry( 3.1, 0.22, 8, 22 );
		tailRingGeo.rotateX( Math.PI / 2 );
		const tailRing = new THREE.Mesh( tailRingGeo, finMat );
		tailRing.position.y = 6.8;
		geometries.push( tailRingGeo );
		g.add( tailRing );

		const wakeGeo = new THREE.ConeGeometry( 2.8, 42, 12, 1, true );
		wakeGeo.translate( 0, 26, 0 );
		const wakeMat = new THREE.MeshBasicMaterial( {
			color: 0xffe4b8, transparent: true, opacity: 0.42,
			side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending,
		} );
		geometries.push( wakeGeo );
		materials.push( wakeMat );
		g.add( new THREE.Mesh( wakeGeo, wakeMat ) );

		return { group: g, wakeMat };

	}

	// Тактический маркер точки падения (внутреннее кольцо — воронка, внешнее — зона разрушений)
	function buildTargetMarker( craterR, blastR, geometries, materials ) {

		const g = new THREE.Group();

		const outerGeo = new THREE.RingGeometry( blastR * 0.96, blastR, 72 );
		outerGeo.rotateX( - Math.PI / 2 );
		const outerMat = new THREE.MeshBasicMaterial( {
			color: 0xff3b2f, transparent: true, opacity: 0.42,
			side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending,
		} );
		geometries.push( outerGeo );
		materials.push( outerMat );
		g.add( new THREE.Mesh( outerGeo, outerMat ) );

		const innerGeo = new THREE.RingGeometry( craterR * 0.85, craterR * 0.96, 48 );
		innerGeo.rotateX( - Math.PI / 2 );
		const innerMat = new THREE.MeshBasicMaterial( {
			color: 0xffaa22, transparent: true, opacity: 0.72,
			side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending,
		} );
		geometries.push( innerGeo );
		materials.push( innerMat );
		const inner = new THREE.Mesh( innerGeo, innerMat );
		g.add( inner );

		const beaconGeo = new THREE.CylinderGeometry( 1.2, 4.2, 420, 14, 1, true );
		beaconGeo.translate( 0, 210, 0 );
		const beaconMat = new THREE.MeshBasicMaterial( {
			color: 0xff4422, transparent: true, opacity: 0.2,
			side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending,
		} );
		geometries.push( beaconGeo );
		materials.push( beaconMat );
		g.add( new THREE.Mesh( beaconGeo, beaconMat ) );

		return { group: g, outerMat, innerMat, beaconMat, inner };

	}

	// Единый кэшируемый шейдер плазмы и дыма (компилируется в WebGL ровно 1 раз на все части гриба!)
	const CLOUD_VERT = /* glsl */`
		uniform float uTime;
		uniform float uFlow;
		uniform float uDisp;
		varying vec3 vNormalW;
		varying float vNoise;

		float turb( vec3 p ) {
			float a = sin( p.x * 2.1 + p.y * 1.7 - uTime * uFlow * 1.4 ) * cos( p.z * 2.3 + p.y * 1.3 );
			float b = sin( p.x * 4.5 - p.z * 3.9 + uTime * uFlow * 2.2 ) * cos( p.y * 4.1 - uTime * uFlow * 1.8 );
			float c = sin( ( p.x + p.y + p.z ) * 7.2 - uTime * uFlow * 3.1 );
			return a * 0.52 + b * 0.32 + c * 0.16;
		}

		void main() {
			vec3 p = position;
			float n = turb( normalize( p + vec3( 0.0001 ) ) * 2.6 + vec3( 0.0, -uTime * uFlow * 0.35, 0.0 ) );
			vNoise = n;
			vec3 displaced = p + normal * ( n * uDisp * max( length( p ), 0.5 ) );
			vNormalW = normalize( mat3( modelMatrix ) * normal );
			gl_Position = projectionMatrix * modelViewMatrix * vec4( displaced, 1.0 );
		}
	`;

	const CLOUD_FRAG = /* glsl */`
		uniform float uHeat;
		uniform float uEmber;
		uniform float uOpacity;
		uniform vec3 uSunDir;
		varying vec3 vNormalW;
		varying float vNoise;

		void main() {
			vec3 nrm = normalize( vNormalW );
			float sunLit = dot( nrm, uSunDir ) * 0.5 + 0.5;
			float underGlow = clamp( -nrm.y * 0.6 + 0.4, 0.0, 1.0 );
			float hot = clamp( uHeat * 1.15 - vNoise * 0.42, 0.0, 1.35 );

			vec3 sootDark = vec3( 0.12, 0.105, 0.10 );
			vec3 sootLit = vec3( 0.50, 0.47, 0.44 );
			vec3 smokeCol = mix( sootDark, sootLit, sunLit * 0.85 );

			vec3 redCol = vec3( 0.92, 0.16, 0.03 );
			vec3 orangeCol = vec3( 1.0, 0.52, 0.09 );
			vec3 whiteCol = vec3( 1.0, 0.97, 0.84 );

			vec3 fireCol = mix( redCol, orangeCol, smoothstep( 0.15, 0.58, hot ) );
			fireCol = mix( fireCol, whiteCol, smoothstep( 0.62, 1.05, hot ) );

			float fireMask = smoothstep( 0.08, 0.72, hot );
			vec3 col = mix( smokeCol, fireCol, fireMask );

			float emberMask = uEmber * underGlow * smoothstep( -0.4, 0.5, -vNoise + 0.15 );
			col += vec3( 1.0, 0.36, 0.06 ) * emberMask * 0.95;

			gl_FragColor = vec4( col, uOpacity );
			#include <colorspace_fragment>
		}
	`;

	function createCloudShaderMaterial( { heat = 1.0, ember = 0.8, opacity = 1.0, flowSpeed = 1.0, dispAmp = 0.14 } = {} ) {

		const mat = new THREE.ShaderMaterial( {
			transparent: true,
			depthWrite: true,
			uniforms: {
				uTime: { value: 0 },
				uHeat: { value: heat },
				uEmber: { value: ember },
				uOpacity: { value: opacity },
				uFlow: { value: flowSpeed },
				uDisp: { value: dispAmp },
				uSunDir: { value: new THREE.Vector3( 0.45, 0.6, - 0.55 ).normalize() },
			},
			vertexShader: CLOUD_VERT,
			fragmentShader: CLOUD_FRAG,
		} );
		mat.customProgramCacheKey = () => 'nuke-cloud-v1';
		return mat;

	}

	function createShockDomeMaterial() {

		const mat = new THREE.ShaderMaterial( {
			transparent: true,
			depthWrite: false,
			side: THREE.DoubleSide,
			blending: THREE.AdditiveBlending,
			uniforms: {
				uOpacity: { value: 0 },
				uColor: { value: new THREE.Color( 0xffe8c4 ) },
			},
			vertexShader: /* glsl */`
				varying vec3 vNormalV;
				varying vec3 vViewDir;
				varying float vY;
				void main() {
					vec4 mv = modelViewMatrix * vec4( position, 1.0 );
					vNormalV = normalize( normalMatrix * normal );
					vViewDir = normalize( -mv.xyz );
					vY = clamp( position.y, 0.0, 1.0 );
					gl_Position = projectionMatrix * mv;
				}
			`,
			fragmentShader: /* glsl */`
				uniform float uOpacity;
				uniform vec3 uColor;
				varying vec3 vNormalV;
				varying vec3 vViewDir;
				varying float vY;
				void main() {
					float ndv = abs( dot( normalize( vNormalV ), normalize( vViewDir ) ) );
					float rim = pow( 1.0 - ndv, 2.2 );
					float groundBand = smoothstep( 0.35, 0.0, vY ) * 0.55;
					float a = ( rim * 0.85 + 0.12 + groundBand ) * uOpacity;
					gl_FragColor = vec4( uColor, clamp( a, 0.0, 0.9 ) );
					#include <colorspace_fragment>
				}
			`,
		} );
		mat.customProgramCacheKey = () => 'nuke-shock-v1';
		return mat;

	}

	// Реалистичный пепельно-оплавленный шейдер самой воронки (вместо бурой земли)
	function createAshCraterMaterial( cx, cz, craterR ) {

		const mat = new THREE.ShaderMaterial( {
			side: THREE.DoubleSide,
			uniforms: {
				uCenter: { value: new THREE.Vector2( cx, cz ) },
				uRadius: { value: craterR },
				uHeat: { value: 1.0 },
				uTime: { value: 0.0 },
				uSunDir: { value: new THREE.Vector3( 0.45, 0.6, - 0.55 ).normalize() },
			},
			vertexShader: /* glsl */`
				varying vec3 vWorldPos;
				varying vec3 vNormalW;
				varying float vRadial;
				void main() {
					vRadial = uv.y;
					vec4 wp = modelMatrix * vec4( position, 1.0 );
					vWorldPos = wp.xyz;
					vNormalW = normalize( mat3( modelMatrix ) * normal );
					gl_Position = projectionMatrix * viewMatrix * wp;
				}
			`,
			fragmentShader: /* glsl */`
				uniform vec2 uCenter;
				uniform float uRadius;
				uniform float uHeat;
				uniform float uTime;
				uniform vec3 uSunDir;
				varying vec3 vWorldPos;
				varying vec3 vNormalW;
				varying float vRadial;

				float hash( vec2 p ) {
					return fract( sin( dot( p, vec2( 127.1, 311.7 ) ) ) * 43758.5453 );
				}
				float vnoise( vec2 p ) {
					vec2 i = floor( p );
					vec2 f = fract( p );
					f = f * f * ( 3.0 - 2.0 * f );
					return mix(
						mix( hash( i ), hash( i + vec2( 1.0, 0.0 ) ), f.x ),
						mix( hash( i + vec2( 0.0, 1.0 ) ), hash( i + vec2( 1.0, 1.0 ) ), f.x ),
						f.y
					);
				}

				void main() {
					vec2 rel = vWorldPos.xz - uCenter;
					float ang = atan( rel.y, rel.x );
					float r = clamp( vRadial, 0.0, 1.0 );

					float ashDrift = vnoise( vWorldPos.xz * 0.045 ) * 0.65 + vnoise( vWorldPos.xz * 0.14 ) * 0.35;
					float fineAsh = vnoise( vWorldPos.xz * 0.65 );
					float rays = 0.5 + 0.5 * sin( ang * 18.0 + ashDrift * 4.0 ) * cos( ang * 9.0 - r * 3.5 );

					vec3 glassBlack = vec3( 0.055, 0.052, 0.052 );
					vec3 charred = vec3( 0.11, 0.105, 0.10 );
					vec3 ashMid = vec3( 0.32, 0.315, 0.305 );
					vec3 ashLight = vec3( 0.56, 0.54, 0.51 );

					float centerZone = 1.0 - smoothstep( 0.08, 0.45, r );
					float ashPatch = smoothstep( 0.30, 0.74, ashDrift * 0.7 + fineAsh * 0.3 + rays * 0.16 );
					float rimSoot = smoothstep( 0.68, 0.98, r ) * ( 0.45 + 0.55 * rays );

					vec3 baseCol = mix( charred, ashMid, ashPatch );
					baseCol = mix( baseCol, ashLight, smoothstep( 0.52, 0.86, ashDrift * 0.6 + fineAsh * 0.4 ) * ( 1.0 - centerZone * 0.7 ) * 0.78 );
					baseCol = mix( baseCol, charred * 0.85, rimSoot * 0.45 );
					baseCol = mix( baseCol, glassBlack, centerZone * 0.78 );

					vec3 nrm = normalize( vNormalW );
					float sunLit = max( dot( nrm, uSunDir ), 0.0 );
					float hemi = 0.44 + 0.56 * clamp( nrm.y * 0.5 + 0.5, 0.0, 1.0 );
					vec3 col = baseCol * ( hemi * 0.78 + sunLit * 0.80 );

					float crackPattern = abs( vnoise( vWorldPos.xz * 0.13 ) - 0.5 ) * 2.0;
					float cracks = smoothstep( 0.16, 0.02, crackPattern );
					float pulse = 0.85 + 0.15 * sin( uTime * 2.2 + r * 8.0 );
					float heatHere = uHeat * ( centerZone * 0.95 + ( 1.0 - r ) * 0.28 ) * pulse;
					vec3 emberCol = mix( vec3( 0.92, 0.20, 0.02 ), vec3( 1.0, 0.74, 0.26 ), clamp( heatHere, 0.0, 1.0 ) );
					float glowMask = clamp( cracks * heatHere * 1.35 + centerZone * heatHere * 0.40, 0.0, 1.0 );
					col = mix( col, emberCol, glowMask );

					gl_FragColor = vec4( col, 1.0 );
					#include <colorspace_fragment>
				}
			`,
		} );
		mat.customProgramCacheKey = () => 'nuke-ash-crater-v1';
		return mat;

	}

	function createAshBlanketMaterial() {

		const mat = new THREE.ShaderMaterial( {
			transparent: true,
			depthWrite: false,
			polygonOffset: true,
			polygonOffsetFactor: - 2,
			uniforms: {
				uHeat: { value: 0.75 },
				uSunDir: { value: new THREE.Vector3( 0.45, 0.6, - 0.55 ).normalize() },
			},
			vertexShader: /* glsl */`
				attribute float aAlpha;
				attribute float aRadial;
				varying float vAlpha;
				varying float vRadial;
				varying vec3 vNormalW;
				varying vec2 vXZ;
				void main() {
					vAlpha = aAlpha;
					vRadial = aRadial;
					vXZ = position.xz;
					vNormalW = normalize( mat3( modelMatrix ) * normal );
					gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
				}
			`,
			fragmentShader: /* glsl */`
				uniform float uHeat;
				uniform vec3 uSunDir;
				varying float vAlpha;
				varying float vRadial;
				varying vec3 vNormalW;
				varying vec2 vXZ;

				float hash( vec2 p ) {
					return fract( sin( dot( p, vec2( 127.1, 311.7 ) ) ) * 43758.5453 );
				}
				float vnoise( vec2 p ) {
					vec2 i = floor( p );
					vec2 f = fract( p );
					f = f * f * ( 3.0 - 2.0 * f );
					return mix(
						mix( hash( i ), hash( i + vec2( 1.0, 0.0 ) ), f.x ),
						mix( hash( i + vec2( 0.0, 1.0 ) ), hash( i + vec2( 1.0, 1.0 ) ), f.x ),
						f.y
					);
				}

				void main() {
					float ang = atan( vXZ.y, vXZ.x );
					float n1 = vnoise( vXZ * 0.022 );
					float n2 = vnoise( vXZ * 0.095 );
					float rays = 0.65 + 0.35 * sin( ang * 23.0 + n1 * 4.5 ) * cos( ang * 9.0 + vRadial * 5.0 );

					vec3 sootCol = vec3( 0.09, 0.085, 0.082 );
					vec3 ashGray = vec3( 0.36, 0.35, 0.34 );
					vec3 ashPale = vec3( 0.60, 0.58, 0.55 );

					// От обугленного эпицентра к обширному слою серого и светлого пепла на соседних кварталах
					float ashMix = smoothstep( 0.06, 0.55, vRadial * 0.72 + n1 * 0.42 );
					vec3 col = mix( sootCol, ashGray, ashMix );
					col = mix( col, ashPale, smoothstep( 0.46, 0.85, n1 * 0.55 + n2 * 0.45 ) * ( 0.45 + 0.55 * vRadial ) * 0.82 );

					vec3 nrm = normalize( vNormalW );
					float sunLit = max( dot( nrm, uSunDir ), 0.0 );
					col *= 0.66 + sunLit * 0.52;

					float glow = uHeat * ( 1.0 - smoothstep( 0.0, 0.22, vRadial ) ) * smoothstep( 0.55, 0.9, n2 );
					col += vec3( 0.95, 0.28, 0.04 ) * glow * 0.75;

					float edgeFade = clamp( vAlpha * ( 0.76 + 0.34 * rays ), 0.0, 0.95 );
					gl_FragColor = vec4( col, edgeFade );
					#include <colorspace_fragment>
				}
			`,
		} );
		mat.customProgramCacheKey = () => 'nuke-ash-blanket-v1';
		return mat;

	}

	// Масштабное пепелище вокруг компактной воронки: вал выброса, широкое поле пепла (до ashR), руины и тлеющие дымки
	function createAshAftermath( world, cx, cz, craterR, blastR, ashR, craterMesh, craterAshMat, blanketMat ) {

		const geometries = [];
		const materials = [];
		const instanced = [];
		const group = new THREE.Group();
		group.name = 'nuke-scorch';
		group.position.set( cx, 0, cz );

		if ( craterMesh ) {

			const prevMat = craterMesh.material;
			craterMesh.material = craterAshMat;
			if ( prevMat && typeof prevMat.dispose === 'function' ) prevMat.dispose();

		} else {

			materials.push( craterAshMat );

		}

		// 1. Вал выброса у края компактной воронки + гигантский пепельный покров поверх снесённых и соседних кварталов
		const lipH = Math.min( 4.8, Math.max( 2.0, craterR * 0.032 ) );
		const midBlast = THREE.MathUtils.lerp( craterR * 1.25, blastR, 0.5 );
		const blanketRings = [
			{ r: craterR * 0.96, a: 0.92, t: 0.00, dy: 0.16 },
			{ r: craterR * 1.03, a: 0.98, t: 0.05, dy: lipH },
			{ r: craterR * 1.14, a: 0.94, t: 0.11, dy: lipH * 0.45 },
			{ r: craterR * 1.32, a: 0.88, t: 0.18, dy: 0.24 },
			{ r: midBlast, a: 0.82, t: 0.38, dy: 0.22 },
			{ r: blastR * 0.96, a: 0.72, t: 0.58, dy: 0.20 },
			{ r: THREE.MathUtils.lerp( blastR, ashR, 0.45 ), a: 0.44, t: 0.78, dy: 0.18 },
			{ r: ashR, a: 0.00, t: 1.00, dy: 0.16 },
		];
		const blanketGeo = buildPolarSurface(
			cx, cz, blanketRings, 64,
			( wx, wz, ring, ang ) => {

				const ridgeVar = ring.dy > 0.5 ? ( 0.72 + 0.28 * Math.sin( ang * 7 + 0.6 ) * Math.cos( ang * 3 ) ) : 1.0;
				return world.heightAt( wx, wz ) + ring.dy * ridgeVar;

			},
			false,
		);
		geometries.push( blanketGeo );
		materials.push( blanketMat );
		group.add( new THREE.Mesh( blanketGeo, blanketMat ) );

		// 2. Разбросанные по всей зоне разрушений (blastR) обугленные руины, бетонные глыбы и шлак
		const RUBBLE_COUNT = 160;
		const rubbleGeo = new THREE.DodecahedronGeometry( 1.0, 0 );
		const rubbleMat = new THREE.MeshLambertMaterial( { color: 0x3b3835, emissive: 0x261006, emissiveIntensity: 0.45 } );
		geometries.push( rubbleGeo );
		materials.push( rubbleMat );
		const rubbleMesh = new THREE.InstancedMesh( rubbleGeo, rubbleMat, RUBBLE_COUNT );
		instanced.push( rubbleMesh );

		for ( let i = 0; i < RUBBLE_COUNT; i ++ ) {

			const ang = ( i / RUBBLE_COUNT ) * Math.PI * 2 + ( Math.random() - 0.5 ) * 0.5;
			const band = i % 4;
			const rad = band === 0
				? craterR * ( 0.15 + Math.random() * 0.80 )
				: band === 1
					? craterR * ( 0.95 + Math.random() * 0.35 )
					: band === 2
						? THREE.MathUtils.lerp( craterR * 1.25, blastR * 0.75, Math.random() )
						: THREE.MathUtils.lerp( blastR * 0.65, blastR * 1.08, Math.random() );
			const lx = Math.cos( ang ) * rad;
			const lz = Math.sin( ang ) * rad;
			const ly = world.heightAt( cx + lx, cz + lz );
			const sx = 1.6 + Math.random() * 5.2;
			const sy = 0.7 + Math.random() * 2.8;
			const sz = 1.6 + Math.random() * 5.0;
			_v2.set( lx, ly + sy * 0.28, lz );
			_euler.set( Math.random() * 6.28, Math.random() * 6.28, Math.random() * 6.28 );
			_q.setFromEuler( _euler );
			_s.set( sx, sy, sz );
			_m.compose( _v2, _q, _s );
			rubbleMesh.setMatrixAt( i, _m );

		}

		rubbleMesh.instanceMatrix.needsUpdate = true;
		group.add( rubbleMesh );

		// 3. Тлеющие дымки, медленно поднимающиеся из пепелища и разрушенных кварталов
		const smokeGeo = new THREE.IcosahedronGeometry( 1.0, 1 );
		const smokeMat = new THREE.MeshLambertMaterial( {
			color: 0x605d5a, transparent: true, opacity: 0.22, depthWrite: false,
		} );
		geometries.push( smokeGeo );
		materials.push( smokeMat );
		const smokePuffs = [];
		for ( let i = 0; i < 18; i ++ ) {

			const mesh = new THREE.Mesh( smokeGeo, smokeMat );
			const ang = ( i / 18 ) * Math.PI * 2 + Math.random() * 0.4;
			const rad = i < 6 ? Math.random() * craterR * 0.75 : THREE.MathUtils.lerp( craterR * 1.1, blastR * 0.85, Math.random() );
			const sx = Math.cos( ang ) * rad;
			const sz = Math.sin( ang ) * rad;
			const gy = world.heightAt( cx + sx, cz + sz );
			group.add( mesh );
			smokePuffs.push( {
				mesh,
				x0: sx, y0: gy, z0: sz,
				phase: i / 18,
				maxH: 65 + Math.random() * 75,
				rad0: 14 + Math.random() * 18,
			} );

		}

		world.group.add( group );

		const entry = {
			group, geometries, materials, instanced,
			craterAshMat, blanketMat, rubbleMat,
			smokePuffs,
		};
		scorches.push( entry );
		while ( scorches.length > MAX_SCORCHES ) disposeScorch( scorches.shift() );
		return entry;

	}

	// Сборка грибовидного облака, ударной волны и разлетающихся горящих обломков (собирается заранее, без фриза!)
	function buildExplosionObjects( cx, baseY, cz, R, geometries, materials, instanced ) {

		const exp = new THREE.Group();
		exp.position.set( cx, baseY, cz );

		const coreGeo = new THREE.SphereGeometry( 1, 24, 16 );
		const coreMat = new THREE.MeshBasicMaterial( {
			color: 0xffffff, transparent: true, opacity: 1.0,
			depthWrite: false, blending: THREE.AdditiveBlending,
		} );
		const core = new THREE.Mesh( coreGeo, coreMat );
		geometries.push( coreGeo );
		materials.push( coreMat );
		exp.add( core );

		const fireballGeo = new THREE.SphereGeometry( 1, 30, 20 );
		const fireballMat = createCloudShaderMaterial( { heat: 1.25, ember: 1.0, opacity: 0.98, flowSpeed: 1.9, dispAmp: 0.14 } );
		const fireball = new THREE.Mesh( fireballGeo, fireballMat );
		geometries.push( fireballGeo );
		materials.push( fireballMat );
		exp.add( fireball );

		const shockGeo = new THREE.SphereGeometry( 1, 36, 18, 0, Math.PI * 2, 0, Math.PI * 0.5 );
		const shockMat = createShockDomeMaterial();
		const shockDome = new THREE.Mesh( shockGeo, shockMat );
		geometries.push( shockGeo );
		materials.push( shockMat );
		exp.add( shockDome );

		const dustRingGeo = new THREE.TorusGeometry( 1, 0.11, 12, 48 );
		dustRingGeo.rotateX( Math.PI / 2 );
		const dustRingMat = createCloudShaderMaterial( { heat: 0.35, ember: 0.3, opacity: 0.78, flowSpeed: 2.2, dispAmp: 0.04 } );
		dustRingMat.depthWrite = false;
		const dustRing = new THREE.Mesh( dustRingGeo, dustRingMat );
		dustRing.position.y = 6;
		geometries.push( dustRingGeo );
		materials.push( dustRingMat );
		exp.add( dustRing );

		const stemGeo = new THREE.CylinderGeometry( 0.65, 1.35, 1.0, 24, 10, false );
		stemGeo.translate( 0, 0.5, 0 );
		const stemMat = createCloudShaderMaterial( { heat: 0.78, ember: 0.85, opacity: 0.96, flowSpeed: 1.6, dispAmp: 0.08 } );
		const stem = new THREE.Mesh( stemGeo, stemMat );
		geometries.push( stemGeo );
		materials.push( stemMat );
		exp.add( stem );

		const skirtGeo = new THREE.TorusGeometry( 1.0, 0.34, 12, 40 );
		skirtGeo.rotateX( Math.PI / 2 );
		const skirtMat = createCloudShaderMaterial( { heat: 0.22, ember: 0.35, opacity: 0.85, flowSpeed: 1.1, dispAmp: 0.10 } );
		const skirt = new THREE.Mesh( skirtGeo, skirtMat );
		skirt.position.y = R * 0.08;
		geometries.push( skirtGeo );
		materials.push( skirtMat );
		exp.add( skirt );

		const capGroup = new THREE.Group();
		const capMat = createCloudShaderMaterial( { heat: 1.05, ember: 0.95, opacity: 0.97, flowSpeed: 1.3, dispAmp: 0.15 } );
		materials.push( capMat );

		const capTorusGeo = new THREE.TorusGeometry( 0.82, 0.42, 18, 44 );
		capTorusGeo.rotateX( Math.PI / 2 );
		geometries.push( capTorusGeo );
		capGroup.add( new THREE.Mesh( capTorusGeo, capMat ) );

		const capDomeGeo = new THREE.SphereGeometry( 0.95, 28, 16, 0, Math.PI * 2, 0, Math.PI * 0.65 );
		capDomeGeo.scale( 1.05, 0.68, 1.05 );
		capDomeGeo.translate( 0, 0.14, 0 );
		geometries.push( capDomeGeo );
		capGroup.add( new THREE.Mesh( capDomeGeo, capMat ) );

		const lobeGeo = new THREE.IcosahedronGeometry( 0.42, 2 );
		geometries.push( lobeGeo );
		for ( let i = 0; i < 10; i ++ ) {

			const a = ( i / 10 ) * Math.PI * 2;
			const lobe = new THREE.Mesh( lobeGeo, capMat );
			const rr = 0.86 + ( i % 2 ) * 0.1;
			lobe.position.set( Math.cos( a ) * rr, - 0.04 + ( i % 3 - 1 ) * 0.06, Math.sin( a ) * rr );
			lobe.scale.set( 1.15, 0.82, 1.15 );
			capGroup.add( lobe );

		}

		exp.add( capGroup );

		const wilsonGeo = new THREE.TorusGeometry( 1.0, 0.13, 10, 44 );
		wilsonGeo.rotateX( Math.PI / 2 );
		const wilsonMat = new THREE.MeshLambertMaterial( {
			color: 0xf4f6f8, emissive: 0x333840, transparent: true, opacity: 0, depthWrite: false,
		} );
		const wilson = new THREE.Mesh( wilsonGeo, wilsonMat );
		geometries.push( wilsonGeo );
		materials.push( wilsonMat );
		exp.add( wilson );

		const DEBRIS_COUNT = 140;
		const debrisGeo = new THREE.DodecahedronGeometry( 1.6, 0 );
		const debrisMat = new THREE.MeshLambertMaterial( { color: 0x453d38, emissive: 0xff5a12, emissiveIntensity: 1.5 } );
		geometries.push( debrisGeo );
		materials.push( debrisMat );
		const debrisMesh = new THREE.InstancedMesh( debrisGeo, debrisMat, DEBRIS_COUNT );
		debrisMesh.frustumCulled = false;
		instanced.push( debrisMesh );
		exp.add( debrisMesh );

		const debris = [];
		for ( let i = 0; i < DEBRIS_COUNT; i ++ ) {

			const ang = Math.random() * Math.PI * 2;
			const r0 = Math.random() * R * 0.9;
			const speedR = 45 + Math.random() * 175;
			const speedY = 50 + Math.random() * 165;
			debris.push( {
				x: Math.cos( ang ) * r0,
				y: 3 + Math.random() * 25,
				z: Math.sin( ang ) * r0,
				vx: Math.cos( ang ) * speedR,
				vy: speedY,
				vz: Math.sin( ang ) * speedR,
				rx: Math.random() * 6.28,
				ry: Math.random() * 6.28,
				rz: Math.random() * 6.28,
				wx: ( Math.random() - 0.5 ) * 7,
				wy: ( Math.random() - 0.5 ) * 7,
				wz: ( Math.random() - 0.5 ) * 7,
				sx: 0.7 + Math.random() * 2.4,
				sy: 0.6 + Math.random() * 1.9,
				sz: 0.7 + Math.random() * 2.4,
				landed: false,
			} );

		}

		const ASH_COUNT = 120;
		const ashGeo = new THREE.PlaneGeometry( 1.5, 1.5 );
		const ashMat = new THREE.MeshBasicMaterial( {
			color: 0xffb266, transparent: true, opacity: 0.78,
			side: THREE.DoubleSide, depthWrite: false,
		} );
		geometries.push( ashGeo );
		materials.push( ashMat );
		const ashMesh = new THREE.InstancedMesh( ashGeo, ashMat, ASH_COUNT );
		ashMesh.frustumCulled = false;
		instanced.push( ashMesh );
		exp.add( ashMesh );

		const ash = [];
		for ( let i = 0; i < ASH_COUNT; i ++ ) {

			const ang = Math.random() * Math.PI * 2;
			const rad = Math.random() * R * 2.4;
			ash.push( {
				x: Math.cos( ang ) * rad,
				y: 8 + Math.random() * ( R * 1.8 ),
				z: Math.sin( ang ) * rad,
				vx: ( Math.random() - 0.3 ) * 16,
				vy: 4 + Math.random() * 24,
				vz: ( Math.random() - 0.5 ) * 16,
				phase: Math.random() * 6.28,
				sc: 0.6 + Math.random() * 1.6,
			} );

		}

		exp.visible = false;
		return {
			group: exp,
			core, coreMat,
			fireball, fireballMat,
			shockDome, shockMat,
			dustRing, dustRingMat,
			stem, stemMat,
			skirt, skirtMat,
			capGroup, capMat,
			wilson, wilsonMat,
			debrisMesh, debrisMat, debris,
			ashMesh, ashMat, ash,
		};

	}

	// Синтез звука: рёв бомбардировщика + сирена + свист падающей бомбы + взрыв + ударная волна
	function createNukeAudio( dropTime, impactTime ) {

		const ctx = api.audio?.ctx;
		const bus = api.audio?.sfxBus;
		if ( ! ctx || ! bus ) return null;

		const nodes = [];
		const track = ( node ) => {

			nodes.push( node );
			return node;

		};

		let noiseBuf = api.audio.noise;
		if ( ! noiseBuf ) {

			const len = ctx.sampleRate * 2;
			noiseBuf = ctx.createBuffer( 1, len, ctx.sampleRate );
			const d = noiseBuf.getChannelData( 0 );
			let b = 0;
			for ( let i = 0; i < len; i ++ ) {

				b = 0.96 * b + 0.04 * ( Math.random() * 2 - 1 );
				d[ i ] = b * 5 + ( Math.random() * 2 - 1 ) * 0.1;

			}

		}

		const now = ctx.currentTime;

		// Рёв турбин бомбардировщика
		const jetNoise = track( ctx.createBufferSource() );
		jetNoise.buffer = noiseBuf;
		jetNoise.loop = true;
		const jetFilter = track( ctx.createBiquadFilter() );
		jetFilter.type = 'bandpass';
		jetFilter.frequency.setValueAtTime( 340, now );
		jetFilter.frequency.linearRampToValueAtTime( 640, now + dropTime );
		jetFilter.frequency.exponentialRampToValueAtTime( 180, now + dropTime + 4.8 );
		jetFilter.Q.value = 0.7;

		const jetGain = track( ctx.createGain() );
		jetGain.gain.setValueAtTime( 0.001, now );
		jetGain.gain.linearRampToValueAtTime( 0.34, now + dropTime );
		jetGain.gain.linearRampToValueAtTime( 0.24, now + impactTime );
		jetGain.gain.exponentialRampToValueAtTime( 0.0001, now + dropTime + 5.2 );

		jetNoise.connect( jetFilter ).connect( jetGain ).connect( bus );
		jetNoise.start( now );
		jetNoise.stop( now + dropTime + 5.4 );

		const engOsc = track( ctx.createOscillator() );
		engOsc.type = 'sawtooth';
		engOsc.frequency.setValueAtTime( 78, now );
		engOsc.frequency.linearRampToValueAtTime( 84, now + dropTime );
		engOsc.frequency.linearRampToValueAtTime( 58, now + dropTime + 4.5 );
		const engFilt = track( ctx.createBiquadFilter() );
		engFilt.type = 'lowpass';
		engFilt.frequency.value = 190;
		const engGain = track( ctx.createGain() );
		engGain.gain.setValueAtTime( 0.001, now );
		engGain.gain.linearRampToValueAtTime( 0.14, now + dropTime );
		engGain.gain.exponentialRampToValueAtTime( 0.0001, now + dropTime + 5.0 );
		engOsc.connect( engFilt ).connect( engGain ).connect( bus );
		engOsc.start( now );
		engOsc.stop( now + dropTime + 5.2 );

		// Тревожная сирена на подлёте
		const sirenGain = track( ctx.createGain() );
		sirenGain.gain.setValueAtTime( 0.001, now );
		sirenGain.gain.linearRampToValueAtTime( 0.11, now + 0.35 );
		sirenGain.gain.setValueAtTime( 0.11, now + dropTime - 0.35 );
		sirenGain.gain.exponentialRampToValueAtTime( 0.0001, now + dropTime + 0.1 );

		const sirenFilter = track( ctx.createBiquadFilter() );
		sirenFilter.type = 'bandpass';
		sirenFilter.frequency.value = 660;
		sirenFilter.Q.value = 1.8;
		sirenFilter.connect( sirenGain ).connect( bus );

		const siren = track( ctx.createOscillator() );
		siren.type = 'triangle';
		siren.frequency.setValueAtTime( 360, now );
		siren.frequency.linearRampToValueAtTime( 700, now + dropTime * 0.55 );
		siren.frequency.linearRampToValueAtTime( 460, now + dropTime );
		siren.connect( sirenFilter );
		siren.start( now );
		siren.stop( now + dropTime + 0.15 );

		return {
			playWhistle( fallDur ) {

				try {

					const t = ctx.currentTime;
					const wGain = track( ctx.createGain() );
					wGain.gain.setValueAtTime( 0.001, t );
					wGain.gain.linearRampToValueAtTime( 0.12, t + 0.25 );
					wGain.gain.exponentialRampToValueAtTime( 0.28, t + Math.max( 0.3, fallDur - 0.08 ) );
					wGain.gain.exponentialRampToValueAtTime( 0.0001, t + fallDur + 0.03 );
					wGain.connect( bus );

					const w1 = track( ctx.createOscillator() );
					w1.type = 'sine';
					w1.frequency.setValueAtTime( 1620, t );
					w1.frequency.exponentialRampToValueAtTime( 215, t + fallDur );
					w1.connect( wGain );
					w1.start( t );
					w1.stop( t + fallDur + 0.05 );

					const w2Gain = track( ctx.createGain() );
					w2Gain.gain.setValueAtTime( 0.001, t );
					w2Gain.gain.exponentialRampToValueAtTime( 0.075, t + Math.max( 0.3, fallDur - 0.1 ) );
					w2Gain.gain.exponentialRampToValueAtTime( 0.0001, t + fallDur + 0.03 );
					w2Gain.connect( bus );

					const w2 = track( ctx.createOscillator() );
					w2.type = 'triangle';
					w2.frequency.setValueAtTime( 3240, t );
					w2.frequency.exponentialRampToValueAtTime( 430, t + fallDur );
					w2.connect( w2Gain );
					w2.start( t );
					w2.stop( t + fallDur + 0.05 );

					api.audio?.click?.( 520, 0.07, 0.32 );

				} catch { /* игнор */ }

			},
			playDetonation() {

				try {

					const t = ctx.currentTime;
					const subOsc = track( ctx.createOscillator() );
					subOsc.type = 'sine';
					subOsc.frequency.setValueAtTime( 108, t );
					subOsc.frequency.exponentialRampToValueAtTime( 22, t + 3.0 );
					const subGain = track( ctx.createGain() );
					subGain.gain.setValueAtTime( 0.74, t );
					subGain.gain.exponentialRampToValueAtTime( 0.001, t + 3.4 );
					subOsc.connect( subGain ).connect( bus );
					subOsc.start( t );
					subOsc.stop( t + 3.5 );

					const rumbleSrc = track( ctx.createBufferSource() );
					rumbleSrc.buffer = noiseBuf;
					rumbleSrc.loop = true;
					const rumbleFilt = track( ctx.createBiquadFilter() );
					rumbleFilt.type = 'lowpass';
					rumbleFilt.frequency.setValueAtTime( 540, t );
					rumbleFilt.frequency.exponentialRampToValueAtTime( 85, t + 6.5 );
					const rumbleGain = track( ctx.createGain() );
					rumbleGain.gain.setValueAtTime( 0.86, t );
					rumbleGain.gain.exponentialRampToValueAtTime( 0.001, t + 8.8 );
					rumbleSrc.connect( rumbleFilt ).connect( rumbleGain ).connect( bus );
					rumbleSrc.start( t );
					rumbleSrc.stop( t + 9.0 );

					api.audio?.burst?.( { freq: 1450, dur: 0.42, gain: 0.65, type: 'bandpass' } );
					api.audio?.burst?.( { freq: 260, dur: 1.6, gain: 0.72, type: 'lowpass' } );

				} catch { /* игнор */ }

			},
			playShockwaveHit() {

				try {

					const t = ctx.currentTime;
					const thump = track( ctx.createOscillator() );
					thump.type = 'triangle';
					thump.frequency.setValueAtTime( 130, t );
					thump.frequency.exponentialRampToValueAtTime( 28, t + 0.85 );
					const thumpGain = track( ctx.createGain() );
					thumpGain.gain.setValueAtTime( 0.66, t );
					thumpGain.gain.exponentialRampToValueAtTime( 0.001, t + 0.9 );
					thump.connect( thumpGain ).connect( bus );
					thump.start( t );
					thump.stop( t + 0.95 );

					api.audio?.burst?.( { freq: 880, dur: 0.5, gain: 0.6, type: 'bandpass' } );
					api.audio?.burst?.( { freq: 160, dur: 1.4, gain: 0.65, type: 'lowpass' } );

				} catch { /* игнор */ }

			},
			stop() {

				for ( const n of nodes ) {

					try {

						if ( typeof n.stop === 'function' ) n.stop();

					} catch { /* уже остановлен */ }

					try {

						if ( typeof n.disconnect === 'function' ) n.disconnect();

					} catch { /* игнор */ }

				}

				nodes.length = 0;

			},
		};

	}

	// Запуск ядерного удара
	function dropNuke() {

		const world = api.world;
		if ( ! world ) return;
		if ( state ) {

			api.ui.showBanner( 'Бомбардировщик уже в небе', 'Дождись завершения удара', 2 );
			return;

		}

		// Масштаб: компактная воронка + обширный снос соседних кварталов + гигантское пепельное поле
		const bounds = world.bounds;
		const mapSize = bounds ? Math.min( bounds.maxX - bounds.minX, bounds.maxZ - bounds.minZ ) : 3000;
		let craterR, blastR, epicenterR, ashR;
		if ( mapSize >= 2400 ) {

			craterR = 135;
			blastR = 460;
			epicenterR = 260;
			ashR = 780;

		} else if ( mapSize >= 1000 ) {

			craterR = 110;
			blastR = Math.round( mapSize * 0.34 );
			epicenterR = 235;
			ashR = Math.round( blastR * 1.65 );

		} else {

			craterR = Math.max( 55, Math.round( mapSize * 0.13 ) );
			blastR = Math.max( 160, Math.round( mapSize * 0.36 ) );
			epicenterR = Math.max( 145, Math.round( blastR * 0.65 ) );
			ashR = Math.round( blastR * 1.6 );

		}

		const treeR = Math.round( blastR * 1.25 );

		const look = api.player.lookDirection( new THREE.Vector3() ).normalize();
		let fx = look.x, fz = look.z;
		const fl = Math.hypot( fx, fz );
		if ( fl > 1e-3 ) { fx /= fl; fz /= fl; }
		else { fx = 0; fz = - 1; }

		const pos = api.player.position;
		let cx = pos.x + fx * ( blastR * 0.85 + 85 );
		let cz = pos.z + fz * ( blastR * 0.85 + 85 );

		// Если игрок целится в землю или далёкий квартал — бьём туда
		const collision = world.raw?.collision;
		if ( collision && typeof collision.raycast === 'function' ) {

			_v1.set( pos.x, pos.y + 1.6, pos.z );
			const hit = collision.raycast( _v1, look, 1400 );
			if ( hit ) {

				const hDist = Math.hypot( hit.point.x - pos.x, hit.point.z - pos.z );
				if ( hDist >= Math.max( 130, craterR * 1.1 ) ) {

					cx = hit.point.x;
					cz = hit.point.z;

				}

			}

		}

		if ( bounds ) {

			const pad = craterR + 20;
			if ( bounds.maxX - bounds.minX > pad * 2 ) cx = THREE.MathUtils.clamp( cx, bounds.minX + pad, bounds.maxX - pad );
			else cx = ( bounds.minX + bounds.maxX ) * 0.5;
			if ( bounds.maxZ - bounds.minZ > pad * 2 ) cz = THREE.MathUtils.clamp( cz, bounds.minZ + pad, bounds.maxZ - pad );
			else cz = ( bounds.minZ + bounds.maxZ ) * 0.5;

		}

		// Компактная пологая воронка в центре эпицентра
		const depth = Math.round( craterR * 0.16 );
		const baseY = world.baseHeightAt( cx, cz );

		const geometries = [];
		const materials = [];
		const instanced = [];
		const root = new THREE.Group();
		root.name = 'nuke-strike';
		world.group.add( root );

		let bx = - fz;
		let bz = fx;
		const bl = Math.hypot( bx, bz );
		if ( bl > 1e-3 ) { bx /= bl; bz /= bl; }
		else { bx = 1; bz = 0; }

		const dropTime = 2.6;
		const fallDur = 2.6;
		const impactTime = dropTime + fallDur; // 5.2 с
		const totalDur = 15.0;

		const bomberAlt = baseY + Math.max( 360, epicenterR * 1.55 );
		const bomberSpeed = 175;
		const bombHorizDrift = 180;
		const releasePos = new THREE.Vector3( cx - bx * bombHorizDrift, bomberAlt - 3.2, cz - bz * bombHorizDrift );
		const impactPos = new THREE.Vector3( cx, baseY, cz );

		const bomberStart = new THREE.Vector3(
			releasePos.x - bx * bomberSpeed * dropTime,
			bomberAlt,
			releasePos.z - bz * bomberSpeed * dropTime,
		);
		const bomberDir = new THREE.Vector3( bx, 0, bz );

		const bomber = buildBomber( geometries, materials );
		bomber.group.position.copy( bomberStart );
		_q.setFromUnitVectors( _fwdZ, bomberDir );
		bomber.group.quaternion.copy( _q );
		root.add( bomber.group );

		const bomb = buildBomb( geometries, materials );
		bomb.group.position.copy( releasePos );
		bomb.group.visible = false;
		root.add( bomb.group );

		const marker = buildTargetMarker( craterR, blastR, geometries, materials );
		marker.group.position.set( cx, baseY + 0.35, cz );
		root.add( marker.group );

		// Собираем меши взрыва и материалы пепелища заранее (во время подлёта), чтобы на кадре взрыва не было фриза!
		const exp = buildExplosionObjects( cx, baseY, cz, epicenterR, geometries, materials, instanced );
		root.add( exp.group );

		const craterAshMat = createAshCraterMaterial( cx, cz, craterR );
		const blanketMat = createAshBlanketMaterial();

		// Асинхронный прогрев шейдеров взрыва на GPU, пока самолёт ещё летит (без блокировки кадров!)
		const renderer = api.raw?.renderer;
		if ( renderer && typeof renderer.compileAsync === 'function' && api.raw?.camera && api.raw?.scene ) {

			try {

				const prevVis = exp.group.visible;
				exp.group.visible = true;
				Promise.resolve( renderer.compileAsync( exp.group, api.raw.camera, api.raw.scene ) ).catch( () => {} );
				exp.group.visible = prevVis;

			} catch { /* игнор */ }

		}

		// Полноэкранная (и VR-совместимая) сфера вспышки вокруг камеры
		let flashMesh = null;
		let flashMat = null;
		if ( api.raw?.camera ) {

			const flashGeo = new THREE.SphereGeometry( 0.24, 16, 8 );
			flashMat = new THREE.MeshBasicMaterial( {
				color: 0xffffff, transparent: true, opacity: 0,
				side: THREE.BackSide, depthTest: false, depthWrite: false, fog: false,
			} );
			flashMesh = new THREE.Mesh( flashGeo, flashMat );
			flashMesh.renderOrder = 10;
			flashMesh.frustumCulled = false;
			flashMesh.visible = false;
			geometries.push( flashGeo );
			materials.push( flashMat );
			api.raw.camera.add( flashMesh );

		}

		const sound = createNukeAudio( dropTime, impactTime );
		api.ui.showBanner( 'БОМБАРДИРОВЩИК НА КУРСЕ!', 'Приближается самолёт с ядерным зарядом', 2.4 );

		state = {
			t: 0,
			dropTime,
			fallDur,
			impactTime,
			totalDur,
			released: false,
			detonated: false,
			craterDone: false,
			aftermathDone: false,
			buildingsDone: false,
			bannerDone: false,
			playerHit: false,
			pushedVehicles: new Set(),
			cx, cz, craterR, blastR, treeR, epicenterR, ashR, depth, baseY,
			bx, bz, bomberAlt, bomberSpeed, bomberStart, bomberDir,
			releasePos, impactPos,
			root, bomber, bomb, marker,
			exp,
			craterMesh: null,
			craterAshMat,
			blanketMat,
			scorch: null,
			flashMesh, flashMat,
			removedBuildings: 0,
			removedTrees: 0,
			geometries, materials, instanced,
			sound,
			audioStop: sound ? () => sound.stop() : null,
		};

	}

	api.addAction( {
		id: 'drop-nuke',
		label: 'Ядерный удар',
		icon: 'warning',
		key: 'KeyN',
		run: dropNuke,
	} );

	api.onUpdate( ( dt ) => {

		// 1. Обновление остывающих пепельных воронок и тлеющих дымков
		for ( const sc of scorches ) {

			if ( sc.craterAshMat.uniforms.uHeat.value > 0.08 ) {

				sc.craterAshMat.uniforms.uHeat.value = Math.max( 0.08, sc.craterAshMat.uniforms.uHeat.value - dt * 0.032 );
				sc.blanketMat.uniforms.uHeat.value = Math.max( 0.0, sc.blanketMat.uniforms.uHeat.value - dt * 0.055 );
				sc.rubbleMat.emissiveIntensity = Math.max( 0.04, sc.rubbleMat.emissiveIntensity - dt * 0.025 );

			}

			sc.craterAshMat.uniforms.uTime.value += dt;
			const st = sc.craterAshMat.uniforms.uTime.value;

			for ( const p of sc.smokePuffs ) {

				const u = ( st * 0.075 + p.phase ) % 1;
				p.mesh.position.set(
					p.x0 + u * 28 + Math.sin( st * 0.6 + p.phase * 6.28 ) * 6,
					p.y0 + 4 + u * p.maxH,
					p.z0 + u * 12,
				);
				const grow = 0.55 + u * 2.0;
				const env = Math.sin( u * Math.PI );
				p.mesh.scale.set( p.rad0 * grow, p.rad0 * grow * ( 0.7 + env * 0.5 ), p.rad0 * grow );
				p.mesh.rotation.y = st * 0.14 + p.phase * 6.28;

			}

		}

		// 2. Постоянная серая дымка и падающий вокруг игрока пепел
		if ( fallout ) {

			fallout.time += dt;
			const ft = fallout.time;
			const pp = api.player.position;
			const halfXZ = fallout.boxXZ * 0.5;
			const halfY = fallout.boxY * 0.5;

			fallout.mat.opacity = 0.68 * fallout.haze;
			fallout.mesh.visible = fallout.haze > 0.01;

			if ( fallout.mesh.visible ) {

				for ( let i = 0; i < fallout.flakes.length; i ++ ) {

					const fl = fallout.flakes[ i ];
					fl.x += ( fl.vx + Math.sin( ft * 0.9 + fl.phase ) * 1.4 ) * dt;
					fl.y += fl.vy * dt;
					fl.z += ( fl.vz + Math.cos( ft * 0.75 + fl.phase ) * 1.4 ) * dt;

					// Бесшовный перенос хлопьев в коробку вокруг игрока
					let dx = fl.x - pp.x;
					if ( dx > halfXZ ) fl.x -= fallout.boxXZ * Math.ceil( ( dx - halfXZ ) / fallout.boxXZ );
					else if ( dx < - halfXZ ) fl.x += fallout.boxXZ * Math.ceil( ( - halfXZ - dx ) / fallout.boxXZ );

					let dz = fl.z - pp.z;
					if ( dz > halfXZ ) fl.z -= fallout.boxXZ * Math.ceil( ( dz - halfXZ ) / fallout.boxXZ );
					else if ( dz < - halfXZ ) fl.z += fallout.boxXZ * Math.ceil( ( - halfXZ - dz ) / fallout.boxXZ );

					let dy = fl.y - pp.y;
					if ( dy < - halfY ) fl.y += fallout.boxY * Math.ceil( ( - halfY - dy ) / fallout.boxY );
					else if ( dy > halfY ) fl.y -= fallout.boxY * Math.ceil( ( dy - halfY ) / fallout.boxY );

					_v2.set( fl.x, fl.y, fl.z );
					_euler.set( ft * fl.spin + fl.phase, ft * 0.8 + fl.phase, fl.phase );
					_q.setFromEuler( _euler );
					_s.setScalar( fl.sc );
					_m.compose( _v2, _q, _s );
					fallout.mesh.setMatrixAt( i, _m );

				}

				fallout.mesh.instanceMatrix.needsUpdate = true;

			}

		}

		if ( ! state ) return;
		const s = state;
		const world = api.world;
		if ( ! world ) {

			disposeState();
			return;

		}

		s.t += dt;
		const t = s.t;

		// Полёт стратегического бомбардировщика (0 .. 10.5 с)
		if ( t < 10.5 ) {

			const afterDrop = Math.max( 0, t - s.dropTime );
			const climb = afterDrop > 0.4 ? Math.pow( afterDrop - 0.4, 1.55 ) * 14 : 0;
			const lateralBank = afterDrop > 0.4 ? Math.pow( afterDrop - 0.4, 1.65 ) * 9 : 0;
			const sideX = - s.bz;
			const sideZ = s.bx;

			const px = s.bomberStart.x + s.bx * s.bomberSpeed * t + sideX * lateralBank;
			const py = s.bomberAlt + climb;
			const pz = s.bomberStart.z + s.bz * s.bomberSpeed * t + sideZ * lateralBank;

			s.bomber.group.position.set( px, py, pz );
			_q.setFromUnitVectors( _fwdZ, s.bomberDir );
			s.bomber.group.quaternion.copy( _q );
			if ( afterDrop > 0.4 ) {

				const turnK = Math.min( 1, ( afterDrop - 0.4 ) / 2.2 );
				s.bomber.group.rotateZ( - turnK * 0.36 );
				s.bomber.group.rotateX( - turnK * 0.14 );

			}

			const bayOpen = t > s.dropTime - 0.7 && t < s.dropTime + 0.9
				? Math.sin( THREE.MathUtils.clamp( ( t - ( s.dropTime - 0.7 ) ) / 1.6, 0, 1 ) * Math.PI )
				: 0;
			s.bomber.bayLeft.rotation.z = - bayOpen * 1.45;
			s.bomber.bayRight.rotation.z = bayOpen * 1.45;

			const bomberFade = t > 8.0 ? THREE.MathUtils.clamp( ( 10.5 - t ) / 2.5, 0, 1 ) : 1;
			s.bomber.trailMat.opacity = 0.34 * bomberFade;
			s.bomber.exhaustMat.opacity = ( 0.65 + 0.18 * Math.sin( t * 35 ) ) * bomberFade;
			s.bomber.group.visible = bomberFade > 0.02;

		} else {

			s.bomber.group.visible = false;

		}

		// Пульсация целеуказателя до взрыва
		if ( t < s.impactTime ) {

			const pAll = t / s.impactTime;
			const pulse = 0.5 + 0.5 * Math.sin( t * ( 6 + pAll * 16 ) );
			s.marker.outerMat.opacity = 0.25 + 0.35 * pulse;
			s.marker.innerMat.opacity = 0.48 + 0.44 * pulse;
			s.marker.beaconMat.opacity = 0.12 + 0.2 * pulse;
			s.marker.inner.scale.setScalar( 1.0 - pAll * 0.5 + pulse * 0.06 );

		}

		if ( t < s.dropTime ) return;

		// Момент сброса бомбы + запуск свиста
		if ( ! s.released ) {

			s.released = true;
			s.bomb.group.visible = true;
			s.sound?.playWhistle( s.fallDur );

		}

		// Падение бомбы по параболе со свистом (2.6 .. 5.2 с)
		if ( t < s.impactTime ) {

			const u = ( t - s.dropTime ) / s.fallDur;
			const x = THREE.MathUtils.lerp( s.releasePos.x, s.impactPos.x, u );
			const z = THREE.MathUtils.lerp( s.releasePos.z, s.impactPos.z, u );
			const y = THREE.MathUtils.lerp( s.releasePos.y, s.impactPos.y, u * u );

			const u2 = Math.min( 1, u + 0.015 );
			const x2 = THREE.MathUtils.lerp( s.releasePos.x, s.impactPos.x, u2 );
			const z2 = THREE.MathUtils.lerp( s.releasePos.z, s.impactPos.z, u2 );
			const y2 = THREE.MathUtils.lerp( s.releasePos.y, s.impactPos.y, u2 * u2 );

			s.bomb.group.position.set( x, y, z );
			_v1.set( x2 - x, y2 - y, z2 - z ).normalize();
			_q.setFromUnitVectors( _down, _v1 );
			s.bomb.group.quaternion.copy( _q );
			s.bomb.group.rotateY( ( t - s.dropTime ) * 3.8 );
			s.bomb.wakeMat.opacity = ( 0.22 + 0.42 * u ) * ( 0.8 + 0.2 * Math.sin( t * 34 ) );
			return;

		}

		const bt = t - s.impactTime; // 0 .. 9.8 с после взрыва
		const dur = s.totalDur - s.impactTime;
		const e = s.exp;
		const R = s.epicenterR;

		// Разносим тяжёлые правки мира на 4 кадра под прикрытием ослепительной белой вспышки — без фриза!
		if ( ! s.detonated ) {

			s.detonated = true;
			s.bomb.group.visible = false;
			s.marker.group.visible = false;
			e.group.visible = true;
			ensureFallout( world );
			s.sound?.playDetonation();

		} else if ( ! s.craterDone ) {

			s.craterDone = true;
			const crater = world.carveCrater( { x: s.cx, z: s.cz, radius: s.craterR, depth: s.depth, wallPower: 2.2 } );
			s.craterMesh = crater?.mesh || null;

		} else if ( ! s.aftermathDone ) {

			s.aftermathDone = true;
			const removedT = world.removeTreesInRadius( s.cx, s.cz, s.treeR );
			s.removedTrees = removedT.count;
			world.raw?.grass?.excludeCircle?.( s.cx, s.cz, s.blastR );
			s.scorch = createAshAftermath( world, s.cx, s.cz, s.craterR, s.blastR, s.ashR, s.craterMesh, s.craterAshMat, s.blanketMat );

		} else if ( ! s.buildingsDone ) {

			s.buildingsDone = true;
			// Передаём { buildMesh: false } — не тратим CPU на сборку меша снесённых домов, который всё равно не нужен
			const removedB = world.removeBuildingsInRadius( s.cx, s.cz, s.blastR, { buildMesh: false } );
			if ( removedB.mesh ) {

				removedB.mesh.traverse( ( o ) => {

					if ( o.geometry ) o.geometry.dispose();

				} );

			}

			s.removedBuildings = removedB.count;

		}

		// Двойная ослепительная вспышка (0 .. 2.0 с)
		if ( s.flashMesh && s.flashMat ) {

			if ( bt < 2.0 ) {

				const dist = Math.hypot( api.player.position.x - s.cx, api.player.position.z - s.cz );
				const distK = THREE.MathUtils.clamp( 1.15 - dist / 2800, 0.5, 1.0 );
				let flash = 0;
				if ( bt < 0.16 ) flash = THREE.MathUtils.lerp( 0.96, 0.72, bt / 0.16 );
				else if ( bt < 0.38 ) flash = THREE.MathUtils.lerp( 0.72, 0.98, ( bt - 0.16 ) / 0.22 );
				else flash = 0.98 * Math.pow( Math.max( 0, 1 - ( bt - 0.38 ) / 1.62 ), 2.2 );
				s.flashMat.opacity = flash * distK;
				s.flashMat.color.copy( _flashWhite ).lerp( _flashWarm, THREE.MathUtils.clamp( ( bt - 0.2 ) / 1.2, 0, 1 ) );
				s.flashMesh.visible = s.flashMat.opacity > 0.005;

			} else {

				s.flashMesh.visible = false;

			}

		}

		// Плавный переход атмосферы: оранжевая засветка взрыва -> серая ядерная дымка + падающий пепел
		if ( fallout ) {

			fallout.blastGlow = bt < 0.35
				? bt / 0.35
				: Math.max( 0, 1 - ( bt - 0.35 ) / 5.2 );
			const targetHaze = THREE.MathUtils.clamp( ( bt - 1.2 ) / 4.2, 0, 1 );
			fallout.haze = Math.max( fallout.haze, targetHaze );
			applyAtmosphere();

		}

		// Плавное рассеивание гриба в последние 2.6 секунды (t = 12.4 .. 15.0 с)
		const fadeOut = bt > dur - 2.6 ? THREE.MathUtils.clamp( ( dur - bt ) / 2.6, 0, 1 ) : 1.0;

		// 1. Внутреннее белое ядро вспышки (0 .. 2.3 с)
		if ( bt < 2.3 ) {

			const k = bt / 2.3;
			const cr = R * ( 0.30 + 0.95 * Math.pow( k, 0.42 ) );
			e.core.scale.setScalar( cr );
			e.core.position.y = cr * 0.45 + bt * 26;
			e.coreMat.opacity = Math.pow( 1 - k, 1.8 );
			e.core.visible = true;

		} else {

			e.core.visible = false;

		}

		// 2. Расширяющийся и поднимающийся огненный шар (0 .. 6.2 с)
		if ( bt < 6.2 ) {

			const fk = bt / 6.2;
			const fRad = R * ( 0.35 + 0.88 * Math.pow( Math.min( bt / 1.9, 1 ), 0.48 ) ) * ( 1 + fk * 0.28 );
			e.fireball.scale.set( fRad, fRad * ( 0.92 + fk * 0.15 ), fRad );
			e.fireball.position.y = fRad * 0.42 + bt * bt * 4.8 + bt * 36;
			e.fireballMat.uniforms.uTime.value = bt;
			e.fireballMat.uniforms.uHeat.value = Math.max( 0.05, 1.35 * Math.pow( 1 - fk, 1.3 ) );
			e.fireballMat.uniforms.uEmber.value = Math.max( 0.1, 1.0 - fk * 0.85 );
			e.fireballMat.uniforms.uOpacity.value = Math.min( 1, ( 1 - Math.max( 0, ( fk - 0.55 ) / 0.45 ) ) * fadeOut );
			e.fireball.visible = e.fireballMat.uniforms.uOpacity.value > 0.02;

		} else {

			e.fireball.visible = false;

		}

		// 3. Сверхзвуковая ударная волна и физический импульс
		const shockSpeed = 380;
		const shockR = 30 + bt * shockSpeed;
		const maxShockR = Math.max( R * 6.0, s.blastR * 3.4 );
		if ( shockR < maxShockR ) {

			const sk = shockR / maxShockR;
			e.shockDome.scale.set( shockR, shockR * 0.72, shockR );
			e.shockMat.uniforms.uOpacity.value = 0.8 * Math.pow( 1 - sk, 1.45 );
			e.shockDome.visible = true;

			e.dustRing.scale.set( shockR * 0.96, 22 + sk * 55, shockR * 0.96 );
			e.dustRingMat.uniforms.uTime.value = bt;
			e.dustRingMat.uniforms.uHeat.value = Math.max( 0, 0.55 * ( 1 - sk * 1.6 ) );
			e.dustRingMat.uniforms.uOpacity.value = 0.74 * Math.pow( 1 - sk, 1.15 );
			e.dustRing.visible = true;

		} else {

			e.shockDome.visible = false;
			e.dustRing.visible = false;

		}

		if ( ! s.playerHit && shockR < maxShockR ) {

			const pp = api.player.position;
			const dx = pp.x - s.cx;
			const dz = pp.z - s.cz;
			const dist = Math.hypot( dx, dz );
			if ( dist <= shockR ) {

				s.playerHit = true;
				const falloff = THREE.MathUtils.clamp( 1 - dist / ( maxShockR * 1.05 ), 0.15, 1.0 );
				const dirX = dist > 1 ? dx / dist : 0;
				const dirZ = dist > 1 ? dz / dist : 1;
				api.player.applyImpulse( new THREE.Vector3( dirX * ( 20 + 40 * falloff ), 11 + 22 * falloff, dirZ * ( 20 + 40 * falloff ) ) );
				if ( dist > 70 ) s.sound?.playShockwaveHit();

			}

		}

		const vehicles = api.raw?.vehicles?.list;
		if ( vehicles && vehicles.length && shockR < maxShockR ) {

			for ( const v of vehicles ) {

				if ( s.pushedVehicles.has( v ) || ! v.phys?.pos || ! v.phys?.vel ) continue;
				const dx = v.phys.pos.x - s.cx;
				const dz = v.phys.pos.z - s.cz;
				const dist = Math.hypot( dx, dz );
				if ( dist <= shockR ) {

					s.pushedVehicles.add( v );
					const falloff = THREE.MathUtils.clamp( 1 - dist / maxShockR, 0.15, 1.0 );
					const dirX = dist > 1 ? dx / dist : 0;
					const dirZ = dist > 1 ? dz / dist : 1;
					v.phys.vel.x += dirX * 34 * falloff;
					v.phys.vel.y += 15 * falloff;
					v.phys.vel.z += dirZ * 34 * falloff;

				}

			}

		}

		// 4. Подъём гигантского грибовидного облака (~1 км в высоту!)
		const riseK = THREE.MathUtils.clamp( bt / 6.8, 0, 1 );
		const riseEase = 1 - Math.pow( 1 - riseK, 2.2 );
		const capH = R * ( 0.48 + 3.75 * riseEase );
		const capRad = R * ( 0.62 + 1.65 * Math.pow( riseEase, 0.72 ) );
		const stemRad = R * ( 0.26 + 0.18 * riseEase );

		e.stem.scale.set( stemRad, Math.max( 10, capH * 0.94 ), stemRad );
		e.stemMat.uniforms.uTime.value = bt;
		e.stemMat.uniforms.uHeat.value = Math.max( 0.04, 0.88 * Math.pow( 1 - riseK, 1.7 ) );
		e.stemMat.uniforms.uEmber.value = Math.max( 0.08, 0.82 * ( 1 - riseK * 0.75 ) );
		e.stemMat.uniforms.uOpacity.value = 0.95 * fadeOut;
		e.stemMat.depthWrite = fadeOut > 0.92;

		const skirtR = R * ( 0.92 + 0.95 * riseEase );
		e.skirt.scale.set( skirtR, R * ( 0.20 + 0.16 * riseEase ), skirtR );
		e.skirtMat.uniforms.uTime.value = bt;
		e.skirtMat.uniforms.uHeat.value = Math.max( 0.0, 0.35 * ( 1 - riseK * 1.5 ) );
		e.skirtMat.uniforms.uOpacity.value = 0.86 * fadeOut;
		e.skirtMat.depthWrite = fadeOut > 0.92;

		e.capGroup.position.y = capH;
		e.capGroup.scale.set( capRad, capRad * ( 0.58 + 0.12 * riseEase ), capRad );
		e.capGroup.rotation.y = bt * 0.09;
		e.capMat.uniforms.uTime.value = bt;
		e.capMat.uniforms.uHeat.value = Math.max( 0.02, 1.15 * Math.pow( 1 - riseK, 1.6 ) );
		e.capMat.uniforms.uEmber.value = Math.max( 0.12, 0.95 * ( 1 - riseK * 0.6 ) );
		e.capMat.uniforms.uOpacity.value = 0.97 * fadeOut;
		e.capMat.depthWrite = fadeOut > 0.92;

		if ( bt > 0.35 && bt < 4.2 ) {

			const wk = ( bt - 0.35 ) / 3.85;
			const wOp = Math.sin( wk * Math.PI ) * 0.64;
			const wRad = R * ( 0.95 + wk * 1.50 );
			e.wilson.position.y = capH * 0.62;
			e.wilson.scale.set( wRad, R * ( 0.12 + wk * 0.08 ), wRad );
			e.wilsonMat.opacity = wOp * fadeOut;
			e.wilson.visible = true;

		} else {

			e.wilson.visible = false;

		}

		// 5. Разлёт горящих обломков
		const coolK = THREE.MathUtils.clamp( bt / 5.8, 0, 1 );
		e.debrisMat.emissiveIntensity = Math.max( 0, 1.6 * ( 1 - coolK ) );
		for ( let i = 0; i < e.debris.length; i ++ ) {

			const d = e.debris[ i ];
			if ( ! d.landed ) {

				d.vy -= 26 * dt;
				d.x += d.vx * dt;
				d.y += d.vy * dt;
				d.z += d.vz * dt;
				d.rx += d.wx * dt;
				d.ry += d.wy * dt;
				d.rz += d.wz * dt;

				const groundRel = world.heightAt( s.cx + d.x, s.cz + d.z ) - s.baseY;
				if ( d.y <= groundRel + 0.8 && d.vy < 0 ) {

					d.y = groundRel + 0.8;
					d.landed = true;

				}

			}

			_v2.set( d.x, d.y, d.z );
			_euler.set( d.rx, d.ry, d.rz );
			_q.setFromEuler( _euler );
			_s.set( d.sx * fadeOut, d.sy * fadeOut, d.sz * fadeOut );
			_m.compose( _v2, _q, _s );
			e.debrisMesh.setMatrixAt( i, _m );

		}

		e.debrisMesh.instanceMatrix.needsUpdate = true;

		// 6. Вихрь искр и пепла вокруг столба
		e.ashMat.color.copy( _ashHot ).lerp( _ashCool, THREE.MathUtils.clamp( bt / 6.5, 0, 1 ) );
		e.ashMat.opacity = 0.74 * fadeOut;
		for ( let i = 0; i < e.ash.length; i ++ ) {

			const a = e.ash[ i ];
			a.x += ( a.vx + Math.sin( bt * 1.8 + a.phase ) * 7 ) * dt;
			a.y += ( a.vy * Math.max( - 0.35, 1 - bt * 0.14 ) ) * dt;
			a.z += ( a.vz + Math.cos( bt * 1.5 + a.phase ) * 7 ) * dt;
			_v2.set( a.x, Math.max( 1, a.y ), a.z );
			_euler.set( bt * 1.4 + a.phase, bt * 0.9, a.phase );
			_q.setFromEuler( _euler );
			_s.setScalar( a.sc );
			_m.compose( _v2, _q, _s );
			e.ashMesh.setMatrixAt( i, _m );

		}

		e.ashMesh.instanceMatrix.needsUpdate = true;

		// 7. Финальный баннер (после сноса зданий и прохода волны)
		if ( bt >= 2.4 && s.buildingsDone && ! s.bannerDone ) {

			s.bannerDone = true;
			const parts = [ `Зона сноса Ø ${Math.round( s.blastR * 2 )} м`, `Зданий: ${s.removedBuildings}` ];
			if ( s.removedTrees > 0 ) parts.push( `Деревьев: ${s.removedTrees}` );
			api.ui.showBanner( 'ЭПИЦЕНТР УНИЧТОЖЕН', parts.join( ' · ' ), 5 );

		}

		if ( t >= s.totalDur ) disposeState();

	} );

	api.onWorldUnload( () => {

		disposeState();
		clearScorches();
		clearFallout();

	} );

	api.onDispose( () => {

		disposeState();
		clearScorches();
		clearFallout();

	} );

}
