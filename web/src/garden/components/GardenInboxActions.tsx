import { Text } from '@react-three/drei'
import { GardenYawBillboard } from '@/garden/components/GardenYawBillboard'
import type { GardenInboxAction } from '@/garden/api/overseerInbox'

const BUTTONS: ReadonlyArray<{ action: GardenInboxAction; label: string; color: string }> = [
    { action: 'done', label: 'Done', color: '#16a34a' },
    { action: 'dismiss', label: 'Dismiss', color: '#64748b' },
    { action: 'open', label: 'Open', color: '#0ea5e9' },
]

const BUTTON_WIDTH = 0.52
const BUTTON_HEIGHT = 0.22
const BUTTON_GAP = 0.08

type GardenInboxActionsProps = {
    position: [number, number, number]
    onSelect: (action: GardenInboxAction) => void
}

/** Deliberate-select buttons for the focused orb's primary inbox item — dispatches through
 * the same open/done/dismiss vocabulary the `/overseer` console uses (no private Garden state). */
export function GardenInboxActions(props: GardenInboxActionsProps) {
    const { position, onSelect } = props
    const totalWidth = BUTTONS.length * BUTTON_WIDTH + (BUTTONS.length - 1) * BUTTON_GAP
    const startX = -totalWidth / 2 + BUTTON_WIDTH / 2

    return (
        <GardenYawBillboard position={position}>
            {BUTTONS.map((button, index) => (
                <group key={button.action} position={[startX + index * (BUTTON_WIDTH + BUTTON_GAP), 0, 0]}>
                    <mesh
                        onClick={(e) => {
                            e.stopPropagation()
                            onSelect(button.action)
                        }}
                    >
                        <planeGeometry args={[BUTTON_WIDTH, BUTTON_HEIGHT]} />
                        <meshBasicMaterial color={button.color} transparent opacity={0.85} />
                    </mesh>
                    <Text
                        position={[0, 0, 0.01]}
                        fontSize={0.09}
                        color="#f8fafc"
                        anchorX="center"
                        anchorY="middle"
                    >
                        {button.label}
                    </Text>
                </group>
            ))}
        </GardenYawBillboard>
    )
}
